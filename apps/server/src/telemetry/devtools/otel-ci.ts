// Pipeline runs read from the CI/CD spans CI systems already export over OpenTelemetry: the
// semantic conventions (`cicd.pipeline.*`, `vcs.*`, e.g. the Collector's GitHub receiver or
// otel-cicd-action) and the Jenkins OpenTelemetry plugin (`ci.pipeline.*`, `git.*`, "Stage: x"
// spans). A leader loop finds the services that carry CI spans, reads their pipeline root spans
// ingested since a per-service watermark and stores each run, with its jobs and steps, through the
// CI Visibility store linked to the original trace. It only reads the spans table; the span write
// path is untouched.
import { sql, type SQL } from 'drizzle-orm';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import type { CiStatus, CiStep } from '../../shared/devtools';
import { query } from '../metrics/db';
import { ingestPipeline } from './ci';
import { defaultBranchOf } from './deployments';
import { apiSource } from './integrations';
import type { JobRecord, PipelineRecord } from './model';
import { guessDefaultBranch } from './providers/common';
import { normalizeRepo, type RepoRef } from './repo';
import { HOUR, MINUTE, clip, int, str } from './util';

/** Provider of the runs read from spans (ci_pipeline_runs.provider). */
export const OTEL_CI_PROVIDER = 'otel';

const CURSOR_KEY = 'devtools.otel_ci.cursors';
const LOOKBACK_MS = 24 * HOUR;
/** Spans ingested in the last seconds wait for the next run, so late batches of a trace settle. */
const DEFAULT_LAG_MS = 30_000;
const PROBE_TTL_MS = 30 * MINUTE;
const PROBE_SAMPLE = 200;
const MAX_PROBES = 100;
const MAX_SERVICES = 2000;
/** Most recent entry spans of a CI service read per run (bounds the cost of a misclassified service). */
const MAX_SCAN = 20_000;
const MAX_ROOTS = 500;
const MAX_TIES = 5000;
const MAX_TRACE_SPANS = 5000;
const MAX_STEPS = 200;
const RUN_BUDGET_MS = 20_000;

/**
 * Attributes of a pipeline run (root) span. Jenkins roots are told by `ci.pipeline.run.number`:
 * Datadog test spans also carry `ci.pipeline.id` and `ci.pipeline.name`, but not that one.
 */
const RUN_KEYS = ['cicd.pipeline.name', 'cicd.pipeline.run.id', 'ci.pipeline.run.number'];
/** Attributes any CI span may carry: one of them in a service's recent spans makes it a CI service. */
const CI_KEYS = [...RUN_KEYS, 'cicd.pipeline.task.name', 'cicd.pipeline.task.type', 'jenkins.pipeline.step.type', 'jenkins.pipeline.step.id'];

const hasAnyKey = (keys: string[]): SQL => sql.join(keys.map((k) => sql`(attributes -> ${k}::text) is not null`), sql` or `);

export interface OtelCiScanOptions {
  /** Clock for stored rows and the service classification cache (tests). */
  now?: number;
  /** Spans ingested more recently than this wait for the next run (default 30 s). */
  lagMs?: number;
}

export interface OtelCiScanResult {
  /** Services classified as carrying CI spans. */
  services: number;
  runs: number;
  /** Pipeline root spans without a usable repository. */
  skipped: number;
}

interface Probe {
  ci: boolean;
  at: number;
}

const probes = new WeakMap<Ctx, Map<string, Probe>>();

interface RootRow {
  trace_id: string;
  span_id: string;
  ing: string;
}

interface SpanRow {
  span_id: string;
  parent_span_id: string | null;
  name: string;
  start_ms: number | string;
  duration_ms: number | string;
  status: string;
  status_message: string | null;
  attributes: Record<string, unknown> | null;
  resource_attributes: Record<string, unknown> | null;
}

/** Reads the pipeline runs of OpenTelemetry CI/CD spans ingested since the last run. */
export async function scanOtelCi(ctx: Ctx, opts: OtelCiScanOptions = {}): Promise<OtelCiScanResult> {
  const started = Date.now();
  const now = opts.now ?? Date.now();
  const lagMs = Math.max(0, opts.lagMs ?? DEFAULT_LAG_MS);
  const result: OtelCiScanResult = { services: 0, runs: 0, skipped: 0 };
  // Database clock: ingested_at comes from now() on the database.
  const [clock] = await query<{ upper: string; floor: string }>(
    ctx,
    sql`select (now() - make_interval(secs => ${lagMs / 1000}))::text as upper, (now() - make_interval(secs => ${LOOKBACK_MS / 1000}))::text as floor`,
  );
  const upper = String(clock!.upper);
  const floor = String(clock!.floor);
  const services = await ciServices(ctx, floor, now);
  result.services = services.ci.length;

  const saved = await getSetting<Record<string, unknown>>(ctx.db, CURSOR_KEY, {});
  const cursors: Record<string, string> = {};
  for (const svc of services.seen) if (typeof saved[svc] === 'string') cursors[svc] = saved[svc];
  let dirty = Object.keys(cursors).length !== Object.keys(saved).length;
  const source = apiSource(OTEL_CI_PROVIDER);

  for (const svc of services.ci) {
    if (Date.now() - started > RUN_BUDGET_MS) break;
    const from = cursors[svc] ?? floor;
    const { roots, next } = await newRoots(ctx, svc, floor, from, upper);
    for (const root of roots) {
      const record = await assembleRun(ctx, root.trace_id, root.span_id);
      if (!record) {
        result.skipped++;
        continue;
      }
      const res = await ingestPipeline(ctx, source, record, now);
      if (res.runIds.length) result.runs++;
      else result.skipped++;
    }
    if (cursors[svc] !== next) {
      cursors[svc] = next;
      dirty = true;
    }
    if (dirty) {
      await setSetting(ctx.db, CURSOR_KEY, cursors);
      dirty = false;
    }
  }
  if (dirty) await setSetting(ctx.db, CURSOR_KEY, cursors);
  return result;
}

/** Recently seen services (not Opsvorn's own `ci:<repo>` traces), and those whose recent spans carry CI attributes. */
async function ciServices(ctx: Ctx, floor: string, now: number): Promise<{ seen: string[]; ci: string[] }> {
  const rows = await query<{ service: string }>(
    ctx,
    sql`select service from apm_services
        where last_seen_at >= ${floor}::timestamptz and service not like 'ci:%'
        group by service order by max(last_seen_at) desc limit ${MAX_SERVICES}`,
  );
  const seen = rows.map((r) => String(r.service));
  let known = probes.get(ctx);
  if (!known) {
    known = new Map();
    probes.set(ctx, known);
  }
  const ci: string[] = [];
  let probed = 0;
  for (const svc of seen) {
    let p = known.get(svc);
    if ((!p || now - p.at > PROBE_TTL_MS) && probed < MAX_PROBES) {
      probed++;
      p = { ci: await carriesCiSpans(ctx, svc, floor), at: now };
      known.set(svc, p);
    }
    if (p?.ci) ci.push(svc);
  }
  const live = new Set(seen);
  for (const svc of known.keys()) if (!live.has(svc)) known.delete(svc);
  return { seen, ci };
}

async function carriesCiSpans(ctx: Ctx, service: string, floor: string): Promise<boolean> {
  const [row] = await query<{ n: number | string }>(
    ctx,
    sql`select count(*)::int as n from (
          select attributes from spans
          where service = ${service} and start_time >= ${floor}::timestamptz
          order by start_time desc limit ${PROBE_SAMPLE}
        ) s where ${hasAnyKey(CI_KEYS)}`,
  );
  return Number(row?.n ?? 0) > 0;
}

/**
 * Pipeline root spans of a service ingested after the watermark: entry spans with run attributes
 * that are trace roots or at least not task spans (a pipeline triggered from another trace).
 */
async function newRoots(ctx: Ctx, service: string, floor: string, from: string, upper: string): Promise<{ roots: RootRow[]; next: string }> {
  const window = (ingested: SQL, limit: number) =>
    query<RootRow>(
      ctx,
      sql`select trace_id, span_id, ing from (
            select trace_id, span_id, parent_span_id, attributes, ingested_at, ingested_at::text as ing
            from spans
            where service = ${service} and is_entry and start_time >= ${floor}::timestamptz
            order by start_time desc limit ${MAX_SCAN}
          ) s
          where ${ingested} and (${hasAnyKey(RUN_KEYS)})
            and (parent_span_id is null or (attributes -> ${'cicd.pipeline.task.name'}::text) is null)
          order by ingested_at, trace_id, span_id
          limit ${limit}`,
    );
  const roots = await window(sql`ingested_at > ${from}::timestamptz and ingested_at <= ${upper}::timestamptz`, MAX_ROOTS + 1);
  if (roots.length <= MAX_ROOTS) return { roots, next: upper };
  // A full page: stop at the last ingest time, reading every root that shares it so none is skipped.
  const last = roots[MAX_ROOTS - 1]!.ing;
  const page = roots.slice(0, MAX_ROOTS).filter((r) => r.ing !== last);
  const ties = await window(sql`ingested_at = ${last}::timestamptz`, MAX_TIES);
  return { roots: [...page, ...ties], next: last };
}

const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : null);

/** OTel `cicd.*.result` values, Jenkins results (SUCCESS, UNSTABLE, FAILURE, ABORTED, NOT_BUILT) and common spellings. */
const RESULTS: Record<string, CiStatus> = {
  success: 'success',
  succeeded: 'success',
  passed: 'success',
  ok: 'success',
  failure: 'failed',
  failed: 'failed',
  error: 'failed',
  timeout: 'failed',
  timed_out: 'failed',
  unstable: 'failed',
  cancellation: 'canceled',
  cancelled: 'canceled',
  canceled: 'canceled',
  aborted: 'canceled',
  skip: 'skipped',
  skipped: 'skipped',
  not_built: 'skipped',
  not_executed: 'skipped',
  neutral: 'skipped',
};

const resultOf = (v: unknown): CiStatus | null => RESULTS[lower(v) ?? ''] ?? null;

/** The first non-empty value of the keys, from the span attributes and then the resource attributes. */
function pick(s: SpanRow, ...keys: string[]): unknown {
  for (const k of keys) {
    for (const src of [s.attributes, s.resource_attributes]) {
      const v = src?.[k];
      if (v !== undefined && v !== null && v !== '') return v;
    }
  }
  return null;
}

const httpUrl = (v: unknown): string | null => {
  const s = str(v, 2000);
  return s && /^https?:\/\//i.test(s) ? s : null;
};

const SHA = /^[0-9a-f]{7,64}$/i;
const VCS_HOSTS: Record<string, string> = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' };
/** Hosts whose run URLs start with the repository path. */
const RUN_URL_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org']);
/** Jenkins `ci.pipeline.multibranch.type` values: the job name ends with the branch, tag or change request. */
const MULTIBRANCH = new Set(['branch', 'tag', 'change_request']);
const RUNNER_KEYS = ['cicd.worker.name', 'ci.pipeline.agent.name', 'jenkins.pipeline.step.agent.label'];

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/** A person: not the Jenkins system or anonymous principal. */
const person = (v: unknown): string | null => {
  const s = str(v, 200);
  return s && !/^(system|anonymous)$/i.test(s) ? s : null;
};

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * The repository a span names: semantic-convention URLs or owner and name, a Jenkins checkout step
 * (`git.repository` is the path, the git server `server.address`), or a run URL on a known host.
 */
function repositoryOf(s: SpanRow, runUrl: string | null): RepoRef | null {
  const direct = normalizeRepo(str(pick(s, 'vcs.repository.url.full', 'vcs.repository.url', 'scm.url'), 2000));
  if (direct) return direct;
  const host = str(s.attributes?.['server.address']);
  const path = str(pick(s, 'git.repository'), 2000);
  if (path) {
    const bare = !path.includes('://') && !path.includes('@');
    const ref = normalizeRepo(bare && host ? `https://${host}/${path.replace(/^\/+/, '')}` : path);
    if (ref) return ref;
  }
  const owner = str(pick(s, 'vcs.owner.name'));
  const name = str(pick(s, 'vcs.repository.name'));
  if (name) {
    const vcsHost = VCS_HOSTS[lower(pick(s, 'vcs.provider.name')) ?? ''] ?? host ?? 'github.com';
    const full = name.includes('/') ? name : owner ? `${owner}/${name}` : null;
    const ref = full ? normalizeRepo(`https://${vcsHost}/${full}`) : null;
    if (ref) return ref;
  }
  return runUrl && RUN_URL_HOSTS.has(hostOf(runUrl)) ? normalizeRepo(runUrl) : null;
}

/** A branch or tag name without `refs/` prefixes and Jenkins checkout patterns (`*` + `/main`, `origin/main`). */
function refName(v: unknown): string | null {
  const s = str(v, 300)
    ?.replace(/^\*\//, '')
    .replace(/^origin\//, '')
    .replace(/^refs\/(heads|tags)\//, '');
  return s && !s.includes('*') ? s : null;
}

/** Who started a Jenkins build and why, from `ci.pipeline.run.cause` ("UserIdCause:alice", "TimerTriggerCause", …). */
function jenkinsCause(root: SpanRow): { user: string | null; trigger: string | null } {
  const raw = root.attributes?.['ci.pipeline.run.cause'];
  const causes = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
  let user: string | null = null;
  let trigger: string | null = null;
  for (const c of causes) {
    const at = c.indexOf(':');
    const kind = at < 0 ? c : c.slice(0, at);
    if (kind === 'UserIdCause') {
      user ??= person(c.slice(at + 1));
      trigger ??= 'manual';
    } else if (kind.startsWith('TimerTrigger')) trigger ??= 'schedule';
    else if (kind === 'UpstreamCause') trigger ??= 'pipeline';
    else if (/SCM|Push|Branch|Event/.test(kind)) trigger ??= 'push';
  }
  return { user, trigger };
}

const startMs = (s: SpanRow) => Number(s.start_ms);
const endMs = (s: SpanRow) => Number(s.start_ms) + Math.max(0, Number(s.duration_ms));
const spanResult = (s: SpanRow): CiStatus => (s.status === 'error' ? 'failed' : 'success');
const byStart = (a: SpanRow, b: SpanRow) => startMs(a) - startMs(b) || a.span_id.localeCompare(b.span_id);
const has = (s: SpanRow, k: string) => s.attributes?.[k] !== undefined && s.attributes?.[k] !== null;
const isTask = (s: SpanRow) => str(s.attributes?.['cicd.pipeline.task.name']) !== null;
const isJenkins = (s: SpanRow) => has(s, 'jenkins.pipeline.step.id') || has(s, 'jenkins.pipeline.step.type');
const stepType = (s: SpanRow) => lower(s.attributes?.['jenkins.pipeline.step.type']) ?? lower(s.attributes?.['cicd.pipeline.task.type']);
const isStage = (s: SpanRow) => stepType(s) === 'stage' || s.name.startsWith('Stage: ');
/** Jenkins agent spans ("Agent", "Agent Allocation"): wrappers, like the "Phase: …" spans. */
const isAgent = (s: SpanRow) => isJenkins(s) && stepType(s) === 'node';
const isPhase = (s: SpanRow) => s.name.startsWith('Phase: ');
/** Jobs: OTel task spans and Jenkins stages (Jenkins also marks its agent and step spans as tasks). */
const isJob = (s: SpanRow) => isStage(s) || (isTask(s) && !isJenkins(s));

/** Reads one pipeline run (root span and its subtree) as a pipeline record, or null without a repository. */
export async function assembleRun(ctx: Ctx, traceId: string, rootSpanId: string): Promise<PipelineRecord | null> {
  const spans = await query<SpanRow>(
    ctx,
    sql`select span_id, parent_span_id, name, (extract(epoch from start_time) * 1000)::float8 as start_ms, duration_ms,
               status, status_message, attributes, resource_attributes
        from spans where trace_id = ${traceId} limit ${MAX_TRACE_SPANS}`,
  );
  const root = spans.find((s) => s.span_id === rootSpanId);
  if (!root) return null;
  const record = toPipelineRecord(traceId, root, spans);
  // Spans do not say which branch is the default one: the one learned from pushes, else by name.
  if (record?.branch) {
    const known = await defaultBranchOf(ctx, normalizeRepo(record.repoUrl)?.repo ?? '');
    record.defaultBranch = known ? record.branch === known : guessDefaultBranch(record.branch);
  }
  return record;
}

/** Maps a pipeline root span and the spans of its trace to a pipeline record. */
function toPipelineRecord(traceId: string, root: SpanRow, spans: SpanRow[]): PipelineRecord | null {
  const runUrl = httpUrl(pick(root, 'cicd.pipeline.run.url.full', 'ci.pipeline.run.url'));
  const rootRunId = str(pick(root, 'cicd.pipeline.run.id'), 200);
  // Another run in the same trace (a Jenkins downstream build, say) is left out with its subtree.
  const otherRun = (s: SpanRow) =>
    !isTask(s) && (has(s, 'ci.pipeline.run.number') || (has(s, 'cicd.pipeline.run.id') && str(s.attributes?.['cicd.pipeline.run.id'], 200) !== rootRunId));
  const byId = new Map<string, SpanRow>();
  const children = new Map<string, SpanRow[]>();
  for (const s of spans) {
    byId.set(s.span_id, s);
    if (!s.parent_span_id || s.span_id === root.span_id || otherRun(s)) continue;
    const list = children.get(s.parent_span_id);
    if (list) list.push(s);
    else children.set(s.parent_span_id, [s]);
  }
  for (const list of children.values()) list.sort(byStart);
  const kids = (s: SpanRow) => children.get(s.span_id) ?? [];

  // The repository: on the root (or its resource), else the first span of the run naming one
  // (Jenkins puts it on the checkout step).
  let repo = repositoryOf(root, runUrl);
  let checkout: SpanRow | null = null;
  if (!repo) {
    const queue = [...kids(root)];
    const visited = new Set<string>([root.span_id]);
    while (queue.length && !repo) {
      const s = queue.shift()!;
      if (visited.has(s.span_id)) continue;
      visited.add(s.span_id);
      repo = repositoryOf(s, null);
      if (repo) checkout = s;
      else queue.unshift(...kids(s));
    }
  }
  if (!repo) return null;

  // Jobs: the outermost task spans (OTel) or stages (Jenkins) under the root; otherwise the root's
  // children, looking through the Jenkins "Phase: …" and agent wrappers.
  const jobs: SpanRow[] = [];
  const seen = new Set<string>([root.span_id]);
  const walk = (s: SpanRow) => {
    for (const c of kids(s)) {
      if (seen.has(c.span_id)) continue;
      seen.add(c.span_id);
      if (isJob(c)) jobs.push(c);
      else walk(c);
    }
  };
  walk(root);
  if (!jobs.length) {
    const top = (s: SpanRow, depth: number): SpanRow[] =>
      kids(s).flatMap((c) => ((isPhase(c) || isAgent(c)) && depth < 20 ? top(c, depth + 1) : [c]));
    jobs.push(...top(root, 0));
  }
  jobs.sort(byStart);

  // Jenkins multibranch jobs are named <project>/<branch, tag or PR-n>: the project is the pipeline.
  const jenkinsId = str(pick(root, 'ci.pipeline.id'), 300);
  const multibranch = lower(pick(root, 'ci.pipeline.multibranch.type'));
  const cut = jenkinsId && MULTIBRANCH.has(multibranch ?? '') ? jenkinsId.lastIndexOf('/') : -1;
  const leaf = cut > 0 ? decode(jenkinsId!.slice(cut + 1)) : null;
  const pipeline =
    (cut > 0 ? jenkinsId!.slice(0, cut) : null) ??
    str(pick(root, 'cicd.pipeline.name', 'ci.pipeline.id', 'ci.pipeline.name'), 300) ??
    (root.name.replace(/^BUILD /, '').trim() || 'pipeline');
  const jenkinsNumber = int(pick(root, 'ci.pipeline.run.number'));
  const runId = rootRunId ?? (jenkinsId && jenkinsNumber !== null ? `${jenkinsId}#${jenkinsNumber}` : `${traceId}:${root.span_id}`);
  const rawRef =
    str(pick(root, 'vcs.ref.head.name', 'vcs.repository.ref.name', 'git.branch'), 300) ??
    (multibranch === 'branch' || multibranch === 'tag' ? leaf : null) ??
    (checkout && multibranch !== 'change_request' ? str(pick(checkout, 'vcs.ref.head.name', 'git.branch'), 300) : null);
  const isTag =
    lower(pick(root, 'vcs.ref.head.type', 'vcs.repository.ref.type')) === 'tag' || multibranch === 'tag' || Boolean(rawRef?.startsWith('refs/tags/'));
  const ref = refName(rawRef);
  const sha = str(pick(root, 'vcs.ref.head.revision', 'vcs.repository.ref.revision', 'git.commit.sha', 'git.commit.id'), 64);
  const changeRequest = multibranch === 'change_request' && leaf ? /^(?:PR|MR)-(\d+)/i.exec(leaf) : null;
  const cause = jenkinsCause(root);
  const start = startMs(root);

  const runnerOf = (job: SpanRow): string | null => {
    const own = str(pick(job, ...RUNNER_KEYS), 200);
    if (own) return own;
    for (const c of kids(job)) if (isAgent(c) && has(c, 'jenkins.pipeline.step.agent.label')) return str(c.attributes?.['jenkins.pipeline.step.agent.label'], 200);
    let p = job.parent_span_id ? byId.get(job.parent_span_id) : undefined;
    for (let depth = 0; p && depth < 50; depth++) {
      const r = str(pick(p, ...RUNNER_KEYS), 200);
      if (r || p.span_id === root.span_id) return r;
      p = p.parent_span_id ? byId.get(p.parent_span_id) : undefined;
    }
    return null;
  };

  return {
    repoUrl: repo.url,
    pipeline,
    runId,
    attempt: Math.max(1, int(pick(root, 'cicd.pipeline.run.attempt', 'ci.pipeline.run.attempt')) ?? 1),
    number: int(pick(root, 'cicd.pipeline.run.number', 'ci.pipeline.run.number')),
    branch: isTag ? null : ref,
    tag: isTag ? ref : null,
    sha: sha && SHA.test(sha) ? sha : null,
    trigger: str(pick(root, 'cicd.pipeline.trigger'), 100) ?? cause.trigger ?? (changeRequest ? 'pull_request' : null),
    status: resultOf(pick(root, 'cicd.pipeline.result', 'ci.pipeline.run.result')) ?? spanResult(root),
    queuedAt: start,
    startedAt: start,
    finishedAt: endMs(root),
    url: runUrl,
    author: person(pick(root, 'ci.pipeline.run.user', 'enduser.id', 'git.commit.author.name')) ?? cause.user,
    commitMessage: str(pick(root, 'git.commit.message'), 2000),
    prNumber: int(pick(root, 'vcs.change.id', 'vcs.repository.change.id')) ?? (changeRequest ? Number(changeRequest[1]) : null),
    defaultBranch: null,
    jobs: jobs.map((j) => toJob(j, kids, runnerOf(j))),
    traceId,
  };
}

function toJob(s: SpanRow, kids: (s: SpanRow) => SpanRow[], runner: string | null): JobRecord {
  const status = resultOf(pick(s, 'cicd.pipeline.task.run.result', 'jenkins.pipeline.step.result')) ?? spanResult(s);
  // Steps: the leaf spans under the job, in start order.
  const leaves: SpanRow[] = [];
  const seen = new Set<string>([s.span_id]);
  const walk = (p: SpanRow) => {
    for (const c of kids(p)) {
      if (seen.has(c.span_id) || leaves.length >= MAX_STEPS) continue;
      seen.add(c.span_id);
      if (kids(c).length) walk(c);
      else leaves.push(c);
    }
  };
  walk(s);
  leaves.sort(byStart);
  const steps: CiStep[] = leaves.map((l, i) => ({
    name: clip(str(l.attributes?.['jenkins.pipeline.step.name']) ?? l.name, 200),
    number: i + 1,
    status: resultOf(pick(l, 'cicd.pipeline.task.run.result', 'jenkins.pipeline.step.result')) ?? spanResult(l),
    startedAt: startMs(l),
    finishedAt: endMs(l),
  }));
  const name =
    str(s.attributes?.['cicd.pipeline.task.name'], 300) ??
    str(s.attributes?.['jenkins.pipeline.step.name'], 300) ??
    (s.name.replace(/^Stage: /, '').trim() || s.name);
  return {
    externalId: s.span_id,
    name,
    stage: null,
    status,
    queuedAt: null,
    startedAt: startMs(s),
    finishedAt: endMs(s),
    runner,
    url: httpUrl(pick(s, 'cicd.pipeline.task.run.url.full')),
    steps,
    failureReason: status === 'failed' ? (str(s.status_message, 500) ?? null) : null,
    allowFailure: false,
  };
}
