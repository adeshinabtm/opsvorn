// Datadog-compatible CI Visibility and DORA intake: the public API v2 bodies of
// POST /api/v2/ci/pipeline (pipeline, stage, job and step events) and
// POST /api/v2/dora/{deployment,failure,incident}, as sent by datadog-ci, the Datadog API clients
// or curl, mapped onto Opsvorn's provider-neutral records.
import crypto from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { ciPipelineRuns } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { CiStatus, CiStep } from '../../shared/devtools';
import type { ChangeEventInput } from '../intake/changes';
import type { IncidentInput } from './deployments';
import { ciStatus, MAX_ITEMS, type Parsed } from './generic';
import type { DeploymentEvent, JobRecord, PipelineRecord } from './model';
import { HOUR, arr, authorName, bool, firstLine, isObj, num, obj, str, toMs, uniq, type Obj } from './util';

/** Datadog accepts up to 1000 pipeline events per request. */
export const MAX_CI_EVENTS = 1000;
const MAX_TAGS = 100;
const HEX_SHA = /^[0-9a-f]{7,64}$/i;

/** `{data: {...}}` or `{data: [...]}`; null when the body is not JSON:API shaped. */
function dataItems(json: unknown): unknown[] | null {
  if (!isObj(json)) return null;
  if (Array.isArray(json.data)) return json.data;
  if (isObj(json.data)) return [json.data];
  return null;
}

const attributesOf = (item: unknown): Obj | null => (isObj(item) && isObj(item.attributes) ? item.attributes : null);

/** Where item `i` sits in the request, for error messages: `data[i]` when `data` is an array. */
const itemPath = (json: unknown, i: number): string => (isObj(json) && Array.isArray(json.data) ? `data[${i}]` : 'data');

/** `key:value` tags, de-duplicated and capped. */
function tagList(v: unknown, extra: string[] = []): string[] {
  const out = [...extra];
  for (const t of arr(v)) {
    const s = str(t, 200);
    if (s) out.push(s);
  }
  return uniq(out).slice(0, MAX_TAGS);
}

/** A lowercase hex commit id, null when absent, or false when present but not a commit id. */
function commitSha(v: unknown): string | null | false {
  const s = str(v, 64);
  if (!s) return null;
  return HEX_SHA.test(s) ? s.toLowerCase() : false;
}

const NOT_JSON_API = 'Expected a JSON:API body: {"data": {"attributes": {...}}}';

// ---------------------------------------------------------------- DORA

/** `POST /api/v2/dora/deployment`: one finished deployment per item. */
export function parseDoraDeployment(json: unknown): Parsed<DeploymentEvent> {
  const out: Parsed<DeploymentEvent> = { items: [], errors: [] };
  const list = dataItems(json);
  if (!list) return { items: [], errors: [NOT_JSON_API] };
  list.slice(0, MAX_ITEMS).forEach((item, i) => {
    const at = `${itemPath(json, i)}.attributes`;
    const a = attributesOf(item);
    if (!a) return void out.errors.push(`${at} is required`);
    const service = str(a.service, 200);
    if (!service) return void out.errors.push(`${at}.service is required`);
    const startedAt = toMs(a.started_at);
    if (startedAt === null) return void out.errors.push(`${at}.started_at is required (Unix time in nanoseconds, milliseconds or seconds)`);
    const finishedAt = toMs(a.finished_at) ?? startedAt;
    if (finishedAt < startedAt) return void out.errors.push(`${at}.finished_at is before started_at`);
    const git = obj(a.git);
    const sha = commitSha(git.commit_sha);
    if (sha === false) return void out.errors.push(`${at}.git.commit_sha must be a hex commit id`);
    const id = str(a.id, 128);
    const team = str(a.team, 100);
    out.items.push({
      externalId: id ? `dd:${id}` : null,
      repoUrl: str(git.repository_url, 500),
      service,
      serviceHints: [],
      env: str(a.env, 100),
      envFallback: null,
      version: str(a.version, 200),
      sha,
      ref: null,
      status: 'success',
      startedAt,
      finishedAt,
      eventAt: finishedAt,
      url: null,
      author: null,
      description: null,
      labels: tagList(a.custom_tags, team ? [`team:${team}`] : []).slice(0, 50),
    });
  });
  if (list.length > MAX_ITEMS) out.errors.push(`At most ${MAX_ITEMS} items per request; ${list.length - MAX_ITEMS} dropped`);
  return out;
}

export interface DoraFailure extends IncidentInput {
  /** Stable key: the sender's id, else a hash of the incident's identity. */
  key: string;
  repoUrl: string | null;
  tags: string[];
}

/** `POST /api/v2/dora/failure` (and the deprecated `/api/v2/dora/incident`). */
export function parseDoraFailure(json: unknown): Parsed<DoraFailure> {
  const out: Parsed<DoraFailure> = { items: [], errors: [] };
  const list = dataItems(json);
  if (!list) return { items: [], errors: [NOT_JSON_API] };
  list.slice(0, MAX_ITEMS).forEach((item, i) => {
    const at = `${itemPath(json, i)}.attributes`;
    const a = attributesOf(item);
    if (!a) return void out.errors.push(`${at} is required`);
    const startedAt = toMs(a.started_at);
    if (startedAt === null) return void out.errors.push(`${at}.started_at is required (Unix time in nanoseconds, milliseconds or seconds)`);
    const finishedAt = toMs(a.finished_at);
    if (finishedAt !== null && finishedAt < startedAt) return void out.errors.push(`${at}.finished_at is before started_at`);
    const services = uniq(
      [...arr(a.services), a.service]
        .map((s) => str(s, 200))
        .filter((s): s is string => s !== null),
    ).slice(0, 50);
    const team = str(a.team, 100);
    if (!services.length && !team) return void out.errors.push(`${at}.services (or team) is required`);
    const git = obj(a.git);
    const sha = commitSha(git.commit_sha);
    if (sha === false) return void out.errors.push(`${at}.git.commit_sha must be a hex commit id`);
    const id = str(a.id, 128);
    const name = str(a.name, 300);
    const key = id ?? crypto.createHash('sha256').update(JSON.stringify([services, team, startedAt, name])).digest('hex').slice(0, 32);
    out.items.push({
      key,
      id,
      name,
      severity: str(a.severity, 40),
      services,
      team,
      env: str(a.env, 100),
      version: str(a.version, 200),
      sha,
      repoUrl: str(git.repository_url, 500),
      startedAt,
      finishedAt,
      tags: tagList(a.custom_tags),
    });
  });
  if (list.length > MAX_ITEMS) out.errors.push(`At most ${MAX_ITEMS} items per request; ${list.length - MAX_ITEMS} dropped`);
  return out;
}

/** Timeline entries for a reported incident: when it started and, once known, when it was resolved. */
export function failureChangeEvents(f: DoraFailure, env: string | null): ChangeEventInput[] {
  const tags: Record<string, string> = {};
  for (const t of f.tags) {
    const i = t.indexOf(':');
    if (i > 0) tags[t.slice(0, i)] = t.slice(i + 1);
  }
  if (f.severity) tags.severity = f.severity;
  if (f.team) tags.team = f.team;
  if (f.id) tags.incident_id = f.id;
  const title = f.name ?? 'Incident';
  const out: ChangeEventInput[] = [];
  for (const service of f.services.length ? f.services.slice(0, 20) : [null]) {
    const base = { kind: 'alert' as const, service, env, version: f.version, tags, source: 'datadog', aggregationKey: `dora-failure:${f.key}` };
    out.push({ ...base, timestamp: f.startedAt, title: `Incident started: ${title}`, alertType: 'error', dedupKey: `dora-failure:${f.key}:${service ?? ''}:start` });
    if (f.finishedAt !== null) {
      out.push({ ...base, timestamp: f.finishedAt, title: `Incident resolved: ${title}`, alertType: 'success', dedupKey: `dora-failure:${f.key}:${service ?? ''}:end` });
    }
  }
  return out;
}

// ---------------------------------------------------------------- CI Visibility pipeline events

interface DdGit {
  repoUrl: string | null;
  sha: string | null;
  branch: string | null;
  tag: string | null;
  defaultBranch: string | null;
  /** Author or committer name; e-mail addresses are never stored. */
  author: string | null;
  message: string | null;
}

function gitOf(v: unknown): DdGit {
  const g = obj(v);
  const sha = commitSha(g.sha);
  let branch = str(g.branch, 300);
  let tag = str(g.tag, 300);
  if (branch?.startsWith('refs/tags/')) {
    tag ??= branch.slice('refs/tags/'.length);
    branch = null;
  }
  branch = branch?.replace(/^refs\/heads\//, '') ?? null;
  return {
    repoUrl: str(g.repository_url, 500),
    sha: sha || null,
    branch,
    tag: tag?.replace(/^refs\/tags\//, '') ?? null,
    defaultBranch: str(g.default_branch, 300)?.replace(/^refs\/heads\//, '') ?? null,
    author: authorName(g.author_name) ?? authorName(g.committer_name),
    message: typeof g.message === 'string' ? firstLine(g.message) : null,
  };
}

/** A job event, waiting for (or attached to) its pipeline run. */
export interface DdJob {
  uid: string;
  pipelineName: string;
  git: DdGit;
  job: JobRecord;
}

export interface DdStep {
  uid: string;
  /** The job's id, or `name:<job name>` when the step only names its job. */
  jobKey: string;
  step: CiStep;
}

export interface DdCiBatch {
  pipelines: Array<{ uid: string; record: PipelineRecord }>;
  jobs: DdJob[];
  steps: DdStep[];
  /** Stage events are accepted; Opsvorn groups jobs by their `stage_name`. */
  stages: number;
  errors: string[];
}

interface Timing {
  status: CiStatus;
  start: number;
  end: number | null;
  queuedAt: number;
}

/** Records a validation error; returns null so callers can `return fail(…)`. */
const failWith =
  (errors: string[]) =>
  (message: string): null => {
    errors.push(message);
    return null;
  };

/** Common checks of every level: a known status, `start`, and `end` once finished. */
function timing(r: Obj, at: string, errors: string[]): Timing | null {
  const fail = failWith(errors);
  const status = ciStatus(r.status);
  if (!status) return fail(`${at}.status "${String(r.status ?? '').slice(0, 40)}" is not one of success, error, canceled, skipped, blocked, running`);
  const start = toMs(r.start);
  if (start === null) return fail(`${at}.start is required (RFC3339)`);
  const end = toMs(r.end);
  if (status !== 'running' && end === null) return fail(`${at}.end is required for a finished ${String(r.level)}`);
  if (end !== null && end < start) return fail(`${at}.end is before start`);
  const queue = num(r.queue_time);
  return { status, start, end: status === 'running' ? null : end, queuedAt: queue && queue > 0 ? start - queue : start };
}

function pipelineEvent(r: Obj, at: string, errors: string[]): { uid: string; record: PipelineRecord } | null {
  const fail = failWith(errors);
  const uid = str(r.unique_id, 190);
  const name = str(r.name, 300);
  if (!uid) return fail(`${at}.unique_id is required`);
  if (!name) return fail(`${at}.name is required`);
  const git = gitOf(r.git);
  if (!git.repoUrl) return fail(`${at}.git.repository_url is required: Opsvorn groups pipeline runs by repository`);
  const t = timing(r, at, errors);
  if (!t) return null;
  const pid = str(r.pipeline_id, 100);
  return {
    uid,
    record: {
      repoUrl: git.repoUrl,
      pipeline: name,
      runId: `dd:${uid}`,
      attempt: 1,
      number: pid && /^#?\d{1,12}$/.test(pid) ? Number(pid.replace('#', '')) : null,
      branch: git.branch,
      tag: git.tag,
      sha: git.sha,
      trigger: bool(r.is_manual) ? 'manual' : isObj(r.parent_pipeline) ? 'pipeline' : null,
      status: t.status,
      queuedAt: t.queuedAt,
      startedAt: t.start,
      finishedAt: t.end,
      url: str(r.url, 1000),
      author: git.author,
      commitMessage: git.message,
      prNumber: null,
      defaultBranch: git.branch && git.defaultBranch ? git.branch === git.defaultBranch : null,
      jobs: [],
    },
  };
}

function parentOf(r: Obj, at: string, errors: string[]): { uid: string; pipelineName: string } | null {
  const fail = failWith(errors);
  const uid = str(r.pipeline_unique_id, 190);
  const pipelineName = str(r.pipeline_name, 300);
  if (!uid) return fail(`${at}.pipeline_unique_id is required`);
  if (!pipelineName) return fail(`${at}.pipeline_name is required`);
  return { uid, pipelineName };
}

function jobEvent(r: Obj, at: string, errors: string[]): DdJob | null {
  const fail = failWith(errors);
  const id = str(r.id, 200);
  const name = str(r.name, 300);
  if (!id) return fail(`${at}.id is required`);
  if (!name) return fail(`${at}.name is required`);
  const parent = parentOf(r, at, errors);
  if (!parent) return null;
  const t = timing(r, at, errors);
  if (!t) return null;
  const node = obj(r.node);
  const error = obj(r.error);
  return {
    ...parent,
    git: gitOf(r.git),
    job: {
      externalId: id,
      name,
      stage: str(r.stage_name, 200),
      status: t.status,
      queuedAt: t.queuedAt,
      startedAt: t.start,
      finishedAt: t.end,
      runner: str(node.name, 200) ?? str(node.hostname, 200),
      url: str(r.url, 1000),
      steps: [],
      failureReason: t.status === 'failed' ? (str(error.message, 500) ?? str(error.type, 200)) : null,
      allowFailure: false,
    },
  };
}

function stepEvent(r: Obj, at: string, errors: string[]): DdStep | null {
  const fail = failWith(errors);
  const name = str(r.name, 300);
  if (!name) return fail(`${at}.name is required`);
  const parent = parentOf(r, at, errors);
  if (!parent) return null;
  const jobId = str(r.job_id, 200);
  const jobName = str(r.job_name, 300);
  if (!jobId && !jobName) return fail(`${at}.job_id or job_name is required (Opsvorn shows steps inside their job)`);
  const t = timing(r, at, errors);
  if (!t) return null;
  return { uid: parent.uid, jobKey: jobId ?? `name:${jobName}`, step: { name, number: null, status: t.status, startedAt: t.start, finishedAt: t.end } };
}

/** `POST /api/v2/ci/pipeline`: one event or an array of events, any level. */
export function parseCiPipelineEvents(json: unknown): DdCiBatch {
  const out: DdCiBatch = { pipelines: [], jobs: [], steps: [], stages: 0, errors: [] };
  const list = dataItems(json);
  if (!list) return { ...out, errors: [NOT_JSON_API] };
  if (list.length > MAX_CI_EVENTS) out.errors.push(`At most ${MAX_CI_EVENTS} events per request; ${list.length - MAX_CI_EVENTS} dropped`);
  list.slice(0, MAX_CI_EVENTS).forEach((item, i) => {
    const at = `${itemPath(json, i)}.attributes.resource`;
    const r = attributesOf(item)?.resource;
    if (!isObj(r)) return void out.errors.push(`${at} is required`);
    switch (r.level) {
      case 'pipeline': {
        const p = pipelineEvent(r, at, out.errors);
        if (p) out.pipelines.push(p);
        return;
      }
      case 'job': {
        const j = jobEvent(r, at, out.errors);
        if (j) out.jobs.push(j);
        return;
      }
      case 'step': {
        const s = stepEvent(r, at, out.errors);
        if (s) out.steps.push(s);
        return;
      }
      case 'stage':
        if (parentOf(r, at, out.errors)) out.stages++;
        return;
      default:
        out.errors.push(`${at}.level must be pipeline, stage, job or step`);
    }
  });
  return out;
}

interface PendingRun {
  at: number;
  jobs: Map<string, DdJob>;
  steps: Map<string, CiStep[]>;
}

/**
 * Job and step events are sent as each finishes (before their pipeline event) and may omit git
 * details. Those Opsvorn cannot place yet wait here, in memory, per pipeline unique id, until the
 * pipeline event (or a stored run) tells which repository the run belongs to.
 */
export class PendingCiEvents {
  private readonly runs = new Map<string, PendingRun>();

  constructor(
    private readonly ttlMs = 6 * HOUR,
    private readonly maxRuns = 5000,
    private readonly maxPerRun = 500,
  ) {}

  private prune(now: number): void {
    for (const [uid, run] of this.runs) {
      if (now - run.at <= this.ttlMs) break;
      this.runs.delete(uid);
    }
  }

  private run(uid: string, now: number): PendingRun {
    this.prune(now);
    let run = this.runs.get(uid);
    if (!run) {
      if (this.runs.size >= this.maxRuns) this.runs.delete(this.runs.keys().next().value!);
      run = { at: now, jobs: new Map(), steps: new Map() };
      this.runs.set(uid, run);
    }
    return run;
  }

  addStep(s: DdStep, now: number): void {
    const run = this.run(s.uid, now);
    // A re-sent step replaces the earlier report of the same step.
    const list = (run.steps.get(s.jobKey) ?? []).filter((x) => x.name !== s.step.name || x.startedAt !== s.step.startedAt);
    if (list.length >= this.maxPerRun) return;
    list.push(s.step);
    run.steps.set(s.jobKey, list);
  }

  addJob(j: DdJob, now: number): void {
    const run = this.run(j.uid, now);
    if (run.jobs.size < this.maxPerRun || run.jobs.has(j.job.externalId)) run.jobs.set(j.job.externalId, j);
  }

  /** Steps waiting for this job (by id or name), numbered by start time. */
  takeSteps(uid: string, job: JobRecord): CiStep[] {
    const run = this.runs.get(uid);
    if (!run) return [];
    const out: CiStep[] = [];
    for (const key of [job.externalId, `name:${job.name}`]) {
      out.push(...(run.steps.get(key) ?? []));
      run.steps.delete(key);
    }
    this.dropIfEmpty(uid, run);
    return out;
  }

  takeJobs(uid: string): DdJob[] {
    const run = this.runs.get(uid);
    if (!run) return [];
    const jobs = [...run.jobs.values()];
    run.jobs.clear();
    this.dropIfEmpty(uid, run);
    return jobs;
  }

  private dropIfEmpty(uid: string, run: PendingRun): void {
    if (!run.jobs.size && !run.steps.size) this.runs.delete(uid);
  }

  /** Waiting job and step events. */
  get size(): number {
    let n = 0;
    for (const run of this.runs.values()) {
      n += run.jobs.size;
      for (const s of run.steps.values()) n += s.length;
    }
    return n;
  }
}

const numbered = (steps: CiStep[]): CiStep[] =>
  [...steps].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).map((s, i) => ({ ...s, number: i + 1 }));

function withSteps(j: DdJob, pending: PendingCiEvents): DdJob {
  const steps = pending.takeSteps(j.uid, j.job);
  return steps.length ? { ...j, job: { ...j.job, steps: numbered([...j.job.steps, ...steps]) } } : j;
}

function partialRun(j: DdJob, git: DdGit, repoUrl: string, now: number): PipelineRecord {
  return {
    repoUrl,
    pipeline: j.pipelineName,
    runId: `dd:${j.uid}`,
    attempt: 1,
    number: null,
    branch: git.branch,
    tag: git.tag,
    sha: git.sha,
    trigger: null,
    status: 'running',
    queuedAt: j.job.queuedAt ?? j.job.startedAt ?? now,
    startedAt: null,
    finishedAt: null,
    url: null,
    author: git.author,
    commitMessage: git.message,
    prNumber: null,
    defaultBranch: git.branch && git.defaultBranch ? git.branch === git.defaultBranch : null,
    jobs: [j.job],
    partial: true,
  };
}

/**
 * Turns a batch into pipeline records: full runs (with the jobs that waited for them) and partial
 * runs for jobs whose repository is known. Everything else waits in `pending`.
 */
export async function assembleCiEvents(ctx: Ctx, provider: string, batch: DdCiBatch, pending: PendingCiEvents, now: number): Promise<PipelineRecord[]> {
  for (const s of batch.steps) pending.addStep(s, now);
  const full = new Map(batch.pipelines.map((p) => [p.uid, p.record]));
  const stored = new Map<string, string>();
  const unplaced = uniq(batch.jobs.filter((j) => !j.git.repoUrl && !full.has(j.uid)).map((j) => `dd:${j.uid}`));
  if (unplaced.length) {
    const rows = await ctx.db
      .select({ runId: ciPipelineRuns.runId, repo: ciPipelineRuns.repo, repoUrl: ciPipelineRuns.repoUrl })
      .from(ciPipelineRuns)
      .where(and(eq(ciPipelineRuns.provider, provider), inArray(ciPipelineRuns.runId, unplaced)));
    for (const r of rows) stored.set(r.runId.slice('dd:'.length), r.repoUrl ?? r.repo);
  }
  const partials = new Map<string, PipelineRecord>();
  for (const raw of batch.jobs) {
    const j = withSteps(raw, pending);
    const run = full.get(j.uid) ?? partials.get(j.uid);
    if (run) {
      run.jobs = [...run.jobs.filter((x) => x.externalId !== j.job.externalId), j.job];
      continue;
    }
    const repoUrl = j.git.repoUrl ?? stored.get(j.uid);
    if (repoUrl) partials.set(j.uid, partialRun(j, j.git, repoUrl, now));
    else pending.addJob(j, now);
  }
  for (const [uid, run] of full) {
    for (const j of pending.takeJobs(uid)) {
      if (!run.jobs.some((x) => x.externalId === j.job.externalId)) run.jobs.push(withSteps(j, pending).job);
    }
  }
  return [...partials.values(), ...full.values()];
}
