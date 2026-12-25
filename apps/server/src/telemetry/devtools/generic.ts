// Opsvorn-native intake payloads (POST /intake/v1/deployments and /intake/v1/ci/pipelines): JSON
// written by scripts, the GitHub composite action or any CD tool, authenticated with an ingest key.
import type { CiStatus, CiStep, CiTestStatus, DeploymentStatus } from '../../shared/devtools';
import type { DeploymentEvent, JobRecord, PipelineRecord, TestRecord } from './model';
import { arr, authorName, bool, firstLine, int, isObj, num, str, toMs, type Obj } from './util';

export interface Parsed<T> {
  items: T[];
  errors: string[];
}

export const MAX_ITEMS = 100;
const MAX_JOBS = 500;
const MAX_STEPS = 200;
const MAX_COMMITS = 1000;

/** Accepts one object, an array, or `{<key>: [...]}`. */
function items(json: unknown, key: string): unknown[] {
  if (Array.isArray(json)) return json;
  if (isObj(json) && Array.isArray(json[key])) return json[key] as unknown[];
  return [json];
}

export function deployStatus(v: unknown): DeploymentStatus | null {
  switch (String(v ?? '').toLowerCase()) {
    case 'success':
    case 'succeeded':
    case 'successful':
    case 'ok':
    case 'completed':
    case 'complete':
    case 'deployed':
    case 'done':
      return 'success';
    case 'failed':
    case 'failure':
    case 'error':
    case 'errored':
      return 'failed';
    case 'canceled':
    case 'cancelled':
    case 'aborted':
    case 'skipped':
      return 'canceled';
    case 'running':
    case 'in_progress':
    case 'started':
    case 'deploying':
      return 'running';
    case 'pending':
    case 'queued':
    case 'waiting':
    case 'created':
      return 'pending';
    default:
      return null;
  }
}

export function ciStatus(v: unknown): CiStatus | null {
  switch (String(v ?? '').toLowerCase()) {
    case 'success':
    case 'succeeded':
    case 'successful':
    case 'passed':
    case 'ok':
    case 'fixed':
      return 'success';
    case 'failed':
    case 'failure':
    case 'error':
    case 'errored':
    case 'broken':
    case 'timed_out':
    case 'timedout':
      return 'failed';
    case 'canceled':
    case 'cancelled':
    case 'aborted':
      return 'canceled';
    case 'skipped':
    case 'not_run':
    case 'neutral':
      return 'skipped';
    case 'running':
    case 'in_progress':
    case 'started':
    case 'pending':
    case 'queued':
    case 'waiting':
      return 'running';
    case 'blocked':
    case 'manual':
    case 'on_hold':
    case 'action_required':
      return 'blocked';
    default:
      return null;
  }
}

function testStatus(v: unknown): CiTestStatus | null {
  switch (String(v ?? '').toLowerCase()) {
    case 'pass':
    case 'passed':
    case 'success':
    case 'ok':
      return 'passed';
    case 'fail':
    case 'failed':
    case 'failure':
    case 'error':
      return 'failed';
    case 'skip':
    case 'skipped':
    case 'pending':
    case 'disabled':
      return 'skipped';
    default:
      return null;
  }
}

const labels = (v: unknown): string[] =>
  arr(v)
    .map((l) => str(l, 100))
    .filter((l): l is string => l !== null)
    .slice(0, 50);

function deploymentCommits(v: unknown): DeploymentEvent['commits'] {
  if (!Array.isArray(v)) return undefined;
  const out: NonNullable<DeploymentEvent['commits']> = [];
  for (const c of v.slice(0, MAX_COMMITS)) {
    const o: Obj = isObj(c) ? c : { sha: c };
    const sha = str(o.sha ?? o.id ?? o.commit_sha, 64);
    if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha)) continue;
    out.push({
      sha: sha.toLowerCase(),
      message: typeof o.message === 'string' ? firstLine(o.message) : null,
      author: authorName(o.author ?? o.author_name),
      timestamp: toMs(o.timestamp ?? o.authored_at ?? o.committed_at),
      prNumber: int(o.pr_number ?? o.pull_request),
    });
  }
  return out;
}

/** `POST /intake/v1/deployments`. */
export function parseDeploymentsBody(json: unknown, now: number): Parsed<DeploymentEvent> {
  const out: Parsed<DeploymentEvent> = { items: [], errors: [] };
  const list = items(json, 'deployments');
  if (list.length > MAX_ITEMS) out.errors.push(`At most ${MAX_ITEMS} deployments per request; ${list.length - MAX_ITEMS} dropped`);
  list.slice(0, MAX_ITEMS).forEach((raw, i) => {
    const at = list.length > 1 ? `deployments[${i}]: ` : '';
    if (!isObj(raw)) return void out.errors.push(`${at}expected an object`);
    const service = str(raw.service, 200);
    const repoUrl = str(raw.repository_url ?? raw.repositoryUrl ?? raw.repo, 500);
    if (!service && !repoUrl) return void out.errors.push(`${at}"service" or "repository_url" is required`);
    const startedAt = toMs(raw.started_at ?? raw.startedAt);
    const finishedAt = toMs(raw.finished_at ?? raw.finishedAt);
    let status: DeploymentStatus | null = deployStatus(raw.status);
    if (raw.status !== undefined && raw.status !== null && !status) return void out.errors.push(`${at}unknown status "${String(raw.status).slice(0, 40)}"`);
    status ??= finishedAt ? 'success' : 'running';
    const sha = str(raw.sha ?? raw.commit_sha ?? raw.git_commit_sha, 64);
    if (sha && !/^[0-9a-f]{7,64}$/i.test(sha)) return void out.errors.push(`${at}"sha" must be a hex commit id`);
    const id = str(raw.id ?? raw.deployment_id, 200);
    out.items.push({
      externalId: id ? `api:${id}` : null,
      repoUrl,
      service,
      serviceHints: [],
      env: str(raw.env ?? raw.environment, 100),
      envFallback: null,
      version: str(raw.version, 200),
      sha: sha?.toLowerCase() ?? null,
      ref: str(raw.ref ?? raw.branch, 300),
      status,
      startedAt: startedAt ?? finishedAt ?? now,
      finishedAt: status === 'running' || status === 'pending' ? null : (finishedAt ?? now),
      eventAt: finishedAt ?? startedAt ?? now,
      url: str(raw.url, 1000),
      author: authorName(raw.author),
      description: str(raw.description, 500),
      labels: labels(raw.labels),
      rollback: bool(raw.rollback) ?? undefined,
      commits: deploymentCommits(raw.commits),
    });
  });
  return out;
}

function steps(v: unknown): CiStep[] {
  return arr(v)
    .slice(0, MAX_STEPS)
    .filter(isObj)
    .map((s, i) => ({
      name: str(s.name, 300) ?? `Step ${i + 1}`,
      number: int(s.number) ?? i + 1,
      status: ciStatus(s.status) ?? 'success',
      startedAt: toMs(s.started_at ?? s.startedAt),
      finishedAt: toMs(s.finished_at ?? s.finishedAt),
    }));
}

export function testRecords(v: unknown): TestRecord[] {
  const out: TestRecord[] = [];
  for (const t of arr(v)) {
    if (!isObj(t)) continue;
    const name = str(t.name, 1000);
    const status = testStatus(t.status);
    if (!name || !status) continue;
    const error = str(t.error ?? t.message, 4000);
    out.push({
      suite: str(t.suite, 500) ?? 'default',
      name,
      file: str(t.file, 500),
      status,
      durationMs: num(t.duration_ms ?? t.durationMs),
      errorType: status === 'failed' ? (t.error_type === 'error' ? 'error' : 'failure') : null,
      error: status === 'failed' ? error : null,
    });
  }
  return out;
}

function jobs(v: unknown, errors: string[], at: string): JobRecord[] {
  const out: JobRecord[] = [];
  arr(v)
    .slice(0, MAX_JOBS)
    .forEach((j, i) => {
      if (!isObj(j)) return void errors.push(`${at}jobs[${i}]: expected an object`);
      const name = str(j.name, 300);
      if (!name) return void errors.push(`${at}jobs[${i}]: "name" is required`);
      const finishedAt = toMs(j.finished_at ?? j.finishedAt);
      const status = ciStatus(j.status) ?? (finishedAt ? 'success' : 'running');
      out.push({
        externalId: str(j.id, 200) ?? `${i + 1}:${name}`,
        name,
        stage: str(j.stage, 200),
        status,
        queuedAt: toMs(j.queued_at ?? j.queuedAt),
        startedAt: toMs(j.started_at ?? j.startedAt),
        finishedAt,
        runner: str(j.runner, 200),
        url: str(j.url, 1000),
        steps: steps(j.steps),
        failureReason: str(j.failure_reason ?? j.failureReason, 500),
        allowFailure: bool(j.allow_failure ?? j.allowFailure) ?? false,
        tests: j.tests ? testRecords(j.tests) : undefined,
      });
    });
  return out;
}

/** `POST /intake/v1/ci/pipelines`. */
export function parsePipelinesBody(json: unknown, now: number): Parsed<PipelineRecord> {
  const out: Parsed<PipelineRecord> = { items: [], errors: [] };
  const list = items(json, 'pipelines');
  if (list.length > MAX_ITEMS) out.errors.push(`At most ${MAX_ITEMS} pipeline runs per request; ${list.length - MAX_ITEMS} dropped`);
  list.slice(0, MAX_ITEMS).forEach((raw, i) => {
    const at = list.length > 1 ? `pipelines[${i}]: ` : '';
    if (!isObj(raw)) return void out.errors.push(`${at}expected an object`);
    const repoUrl = str(raw.repository_url ?? raw.repositoryUrl ?? raw.repo, 500);
    const pipeline = str(raw.pipeline ?? raw.name, 300);
    const runId = str(raw.run_id ?? raw.runId ?? raw.id, 200);
    if (!repoUrl) return void out.errors.push(`${at}"repository_url" is required`);
    if (!pipeline) return void out.errors.push(`${at}"pipeline" is required`);
    if (!runId) return void out.errors.push(`${at}"run_id" is required`);
    const finishedAt = toMs(raw.finished_at ?? raw.finishedAt);
    const startedAt = toMs(raw.started_at ?? raw.startedAt);
    let status = ciStatus(raw.status);
    if (raw.status !== undefined && raw.status !== null && !status) return void out.errors.push(`${at}unknown status "${String(raw.status).slice(0, 40)}"`);
    status ??= finishedAt ? 'success' : 'running';
    const sha = str(raw.sha ?? raw.commit_sha, 64);
    if (sha && !/^[0-9a-f]{7,64}$/i.test(sha)) return void out.errors.push(`${at}"sha" must be a hex commit id`);
    out.items.push({
      repoUrl,
      pipeline,
      runId: `api:${runId}`,
      attempt: Math.max(1, int(raw.attempt) ?? 1),
      number: int(raw.number),
      branch: str(raw.branch, 300),
      tag: str(raw.tag, 300),
      sha: sha?.toLowerCase() ?? null,
      trigger: str(raw.trigger ?? raw.event, 100),
      status,
      queuedAt: toMs(raw.queued_at ?? raw.queuedAt) ?? startedAt ?? finishedAt ?? now,
      startedAt,
      finishedAt,
      url: str(raw.url, 1000),
      author: authorName(raw.author),
      commitMessage: typeof raw.commit_message === 'string' ? firstLine(raw.commit_message) : null,
      prNumber: int(raw.pr_number),
      defaultBranch: bool(raw.default_branch),
      jobs: jobs(raw.jobs, out.errors, at),
    });
  });
  return out;
}
