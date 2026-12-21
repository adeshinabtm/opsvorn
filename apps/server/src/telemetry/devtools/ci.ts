// CI Visibility store: pipeline runs, jobs and test results from CI providers, flaky test
// detection, retention, and the derived metrics and traces written once a run finishes.
import { and, asc, eq, inArray, isNull, lt, lte, sql, type SQL } from 'drizzle-orm';
import { ciJobs, ciPipelineRuns, ciTestRuns, ciTests } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { isTerminalCiStatus, type CiStatus } from '../../shared/devtools';
import { query } from '../metrics/db';
import { usageMeter } from '../intake/usage';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { writeSpans } from '../traces/store';
import type { SpanInput } from '../types';
import type { IngestSource } from './integrations';
import type { JobRecord, PipelineRecord, TestRecord } from './model';
import { normalizeRepo, type RepoRef } from './repo';
import { branchAllowed } from './scm';
import { ciSettings } from './settings';
import { DAY, MINUTE, chunks, clip, dateOrNull, hexId } from './util';

export type CiRunRow = typeof ciPipelineRuns.$inferSelect;
export type CiJobRow = typeof ciJobs.$inferSelect;

export const TERMINAL_CI: CiStatus[] = ['success', 'failed', 'canceled', 'skipped'];
const MAX_JOBS = 500;
const MAX_STEPS = 200;
const MAX_TESTS = 50_000;
const FINALIZE_DELAY_MS = 30_000;
const STALE_RUN_MS = 10 * MINUTE;
const METRIC_OPTS = (now: number) => ({ maxPastMs: 400 * DAY, maxFutureMs: DAY, now });

const keepTerminal = (col: SQL | unknown) =>
  sql`(${col} in ('success','failed','canceled','skipped') and excluded.status not in ('success','failed','canceled','skipped'))`;

const idIn = (col: SQL, ids: string[]) => sql`${col} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`;

export interface CiIngestResult {
  pipelines: number;
  jobs: number;
  tests: number;
  runIds: string[];
}

const NOTHING: CiIngestResult = { pipelines: 0, jobs: 0, tests: 0, runIds: [] };

/** Stores a pipeline run event (full, or partial from a job event) with its jobs and tests. */
export async function ingestPipeline(ctx: Ctx, source: IngestSource, p: PipelineRecord, now = Date.now()): Promise<CiIngestResult> {
  const repo = normalizeRepo(p.repoUrl);
  if (!repo || !branchAllowed(source, p.branch)) return NOTHING;
  const key = `devtools:ci:${source.provider}:${repo.repo}:${p.runId}:${p.attempt}`;
  return ctx.mutex.run(key, async () => {
    const run = await upsertRun(ctx, source, repo, p, now);
    let jobs = 0;
    let tests = 0;
    for (const j of p.jobs.slice(0, MAX_JOBS)) {
      const job = await upsertJob(ctx, run.id, j, now);
      jobs++;
      if (j.tests?.length) {
        tests += await ingestTests(
          ctx,
          { repo: repo.repo, service: null, pipelineRunId: run.id, jobId: job.id, sha: run.sha, branch: run.branch, ts: j.finishedAt ?? now },
          j.tests,
        );
      }
    }
    await refreshDurations(ctx, run.id);
    return { pipelines: p.partial ? 0 : 1, jobs, tests, runIds: [run.id] };
  });
}

async function upsertRun(ctx: Ctx, source: IngestSource, repo: RepoRef, p: PipelineRecord, now: number): Promise<CiRunRow> {
  const t = ciPipelineRuns;
  const partial = p.partial === true;
  const terminal = isTerminalCiStatus(p.status);
  // Partial records fill gaps; full pipeline events win.
  const pick = (col: unknown, name: string) => (partial ? sql`coalesce(${col}, excluded.${sql.raw(name)})` : sql`coalesce(excluded.${sql.raw(name)}, ${col})`);
  const [row] = await ctx.db
    .insert(t)
    .values({
      provider: source.provider,
      integrationId: source.integrationId,
      repo: repo.repo,
      repoUrl: repo.url,
      pipeline: clip(p.pipeline, 300),
      runId: p.runId.slice(0, 200),
      attempt: Math.max(1, p.attempt),
      number: p.number,
      branch: p.branch,
      tag: p.tag,
      sha: p.sha?.toLowerCase() ?? null,
      trigger: p.trigger,
      status: partial ? 'running' : p.status,
      queuedAt: new Date(p.queuedAt),
      startedAt: dateOrNull(p.startedAt),
      finishedAt: !partial && terminal ? new Date(p.finishedAt ?? now) : null,
      url: p.url,
      author: p.author,
      commitMessage: p.commitMessage ? clip(p.commitMessage, 300) : null,
      prNumber: p.prNumber,
      defaultBranch: p.defaultBranch,
      traceId: p.traceId ?? null,
      updatedAt: new Date(now),
    })
    .onConflictDoUpdate({
      target: [t.provider, t.repo, t.runId, t.attempt],
      set: {
        integrationId: sql`coalesce(${t.integrationId}, excluded.integration_id)`,
        repoUrl: pick(t.repoUrl, 'repo_url'),
        pipeline: partial ? sql`${t.pipeline}` : sql`excluded.pipeline`,
        number: pick(t.number, 'number'),
        branch: pick(t.branch, 'branch'),
        tag: pick(t.tag, 'tag'),
        sha: pick(t.sha, 'sha'),
        trigger: pick(t.trigger, 'trigger'),
        status: partial ? sql`${t.status}` : sql`case when ${keepTerminal(t.status)} then ${t.status} else excluded.status end`,
        queuedAt: sql`least(${t.queuedAt}, excluded.queued_at)`,
        startedAt: pick(t.startedAt, 'started_at'),
        finishedAt: partial ? sql`${t.finishedAt}` : sql`case when ${keepTerminal(t.status)} then ${t.finishedAt} else excluded.finished_at end`,
        url: pick(t.url, 'url'),
        author: pick(t.author, 'author'),
        commitMessage: pick(t.commitMessage, 'commit_message'),
        prNumber: pick(t.prNumber, 'pr_number'),
        defaultBranch: pick(t.defaultBranch, 'default_branch'),
        traceId: sql`coalesce(${t.traceId}, excluded.trace_id)`,
        updatedAt: sql`excluded.updated_at`,
      },
    })
    .returning();
  return row!;
}

async function upsertJob(ctx: Ctx, runId: string, j: JobRecord, now: number): Promise<CiJobRow> {
  const t = ciJobs;
  const terminal = isTerminalCiStatus(j.status);
  const [row] = await ctx.db
    .insert(t)
    .values({
      pipelineRunId: runId,
      externalId: j.externalId.slice(0, 200),
      name: clip(j.name, 300),
      stage: j.stage,
      status: j.status,
      queuedAt: dateOrNull(j.queuedAt),
      startedAt: dateOrNull(j.startedAt),
      finishedAt: terminal ? dateOrNull(j.finishedAt ?? j.startedAt ?? now) : null,
      runner: j.runner,
      url: j.url,
      steps: j.steps.slice(0, MAX_STEPS),
      failureReason: j.failureReason ? clip(j.failureReason, 500) : null,
      allowFailure: j.allowFailure,
      updatedAt: new Date(now),
    })
    .onConflictDoUpdate({
      target: [t.pipelineRunId, t.externalId],
      set: {
        name: sql`excluded.name`,
        stage: sql`coalesce(excluded.stage, ${t.stage})`,
        status: sql`case when ${keepTerminal(t.status)} then ${t.status} else excluded.status end`,
        queuedAt: sql`least(${t.queuedAt}, excluded.queued_at)`,
        startedAt: sql`coalesce(excluded.started_at, ${t.startedAt})`,
        finishedAt: sql`case when ${keepTerminal(t.status)} then ${t.finishedAt} else coalesce(excluded.finished_at, ${t.finishedAt}) end`,
        runner: sql`coalesce(excluded.runner, ${t.runner})`,
        url: sql`coalesce(excluded.url, ${t.url})`,
        steps: sql`case when ${keepTerminal(t.status)} or jsonb_array_length(excluded.steps) = 0 then ${t.steps} else excluded.steps end`,
        failureReason: sql`case when ${keepTerminal(t.status)} then ${t.failureReason} else coalesce(excluded.failure_reason, ${t.failureReason}) end`,
        allowFailure: sql`excluded.allow_failure`,
        updatedAt: sql`excluded.updated_at`,
      },
    })
    .returning();
  return row!;
}

const msBetween = (a: string, b: string) => sql.raw(`greatest(0, (extract(epoch from (${a} - ${b})) * 1000)::bigint)`);

async function refreshDurations(ctx: Ctx, runId: string): Promise<void> {
  await ctx.db.execute(sql`
    update ci_jobs set
      duration_ms = case when finished_at is not null and started_at is not null then ${msBetween('finished_at', 'started_at')} end,
      queue_ms = case when started_at is not null and queued_at is not null then ${msBetween('started_at', 'queued_at')} end
    where pipeline_run_id = ${runId}`);
  await ctx.db.execute(sql`
    update ci_pipeline_runs set
      duration_ms = case when finished_at is not null then ${msBetween('finished_at', 'coalesce(started_at, queued_at)')} end,
      queue_ms = case when started_at is not null then ${msBetween('started_at', 'queued_at')} end
    where id = ${runId}`);
}

// ---------------------------------------------------------------- tests and flaky detection

export interface TestContext {
  repo: string;
  service: string | null;
  pipelineRunId: string | null;
  jobId: string | null;
  sha: string | null;
  branch: string | null;
  ts: number;
}

const testKey = (suite: string, name: string) => `${suite}\u0000${name}`;

export interface TestUpload {
  repoUrl: string;
  service: string | null;
  branch: string | null;
  sha: string | null;
  pipeline: string | null;
  runId: string | null;
  job: string | null;
}

/**
 * Finds the pipeline run (and job) that uploaded test reports belong to: by run id when given,
 * otherwise the latest run of the commit. Null ids when nothing matches (results are kept unattached).
 * `finishedAt` is when the job (else the run) finished, null while it runs: results uploaded after
 * the fact are timed like the run they belong to.
 */
export async function locateRun(
  ctx: Ctx,
  u: TestUpload,
): Promise<{ repo: string; runRowId: string | null; jobRowId: string | null; sha: string | null; branch: string | null; finishedAt: number | null }> {
  const repo = normalizeRepo(u.repoUrl);
  if (!repo) throw new Error('Invalid repository URL');
  const conds: SQL[] = [eq(ciPipelineRuns.repo, repo.repo)];
  if (u.pipeline) conds.push(eq(ciPipelineRuns.pipeline, u.pipeline));
  if (u.runId) conds.push(inArray(ciPipelineRuns.runId, [u.runId, `api:${u.runId}`, `dd:${u.runId}`]));
  else if (u.sha) conds.push(sql`lower(${ciPipelineRuns.sha}) = ${u.sha.toLowerCase()}`);
  else return { repo: repo.repo, runRowId: null, jobRowId: null, sha: null, branch: u.branch, finishedAt: null };
  const [run] = await ctx.db
    .select({ id: ciPipelineRuns.id, sha: ciPipelineRuns.sha, branch: ciPipelineRuns.branch, finishedAt: ciPipelineRuns.finishedAt })
    .from(ciPipelineRuns)
    .where(and(...conds))
    .orderBy(sql`${ciPipelineRuns.queuedAt} desc`, sql`${ciPipelineRuns.attempt} desc`)
    .limit(1);
  if (!run) return { repo: repo.repo, runRowId: null, jobRowId: null, sha: u.sha, branch: u.branch, finishedAt: null };
  let jobRowId: string | null = null;
  let finishedAt = run.finishedAt?.getTime() ?? null;
  if (u.job) {
    const [job] = await ctx.db
      .select({ id: ciJobs.id, finishedAt: ciJobs.finishedAt })
      .from(ciJobs)
      .where(and(eq(ciJobs.pipelineRunId, run.id), eq(ciJobs.name, u.job)))
      .limit(1);
    jobRowId = job?.id ?? null;
    if (job) finishedAt = job.finishedAt?.getTime() ?? null;
  }
  return { repo: repo.repo, runRowId: run.id, jobRowId, sha: u.sha ?? run.sha, branch: u.branch ?? run.branch, finishedAt };
}

/** Stores test results, flags tests that both passed and failed on one commit, refreshes rates. */
export async function ingestTests(ctx: Ctx, c: TestContext, tests: TestRecord[], now = Date.now()): Promise<number> {
  const list = tests.slice(0, MAX_TESTS).map((t) => ({ ...t, suite: clip(t.suite || 'default', 500), name: clip(t.name, 1000) }));
  if (!list.length) return 0;
  const ts = new Date(c.ts);
  const sha = c.sha?.toLowerCase() ?? null;
  const latest = new Map<string, (typeof list)[number]>();
  for (const t of list) latest.set(testKey(t.suite, t.name), t);
  const ids = new Map<string, string>();
  for (const part of chunks([...latest.values()], 500)) {
    const res = await ctx.db
      .insert(ciTests)
      .values(part.map((t) => ({ repo: c.repo, suite: t.suite, name: t.name, file: t.file, service: c.service, firstSeenAt: ts, lastSeenAt: ts, lastStatus: t.status })))
      .onConflictDoUpdate({
        target: [ciTests.repo, ciTests.suite, ciTests.name],
        set: {
          file: sql`coalesce(excluded.file, ${ciTests.file})`,
          service: sql`coalesce(excluded.service, ${ciTests.service})`,
          lastStatus: sql`case when excluded.last_seen_at >= ${ciTests.lastSeenAt} then excluded.last_status else ${ciTests.lastStatus} end`,
          lastSeenAt: sql`greatest(${ciTests.lastSeenAt}, excluded.last_seen_at)`,
          firstSeenAt: sql`least(${ciTests.firstSeenAt}, excluded.first_seen_at)`,
        },
      })
      .returning({ id: ciTests.id, suite: ciTests.suite, name: ciTests.name });
    for (const r of res) ids.set(testKey(r.suite, r.name), r.id);
  }
  const runs = list
    .map((t) => ({
      testId: ids.get(testKey(t.suite, t.name))!,
      pipelineRunId: c.pipelineRunId,
      jobId: c.jobId,
      repo: c.repo,
      ts,
      status: t.status,
      durationMs: t.durationMs,
      errorType: t.status === 'failed' ? (t.errorType ?? 'failure') : null,
      error: t.error ? clip(t.error, 4000) : null,
      sha,
      branch: c.branch,
    }))
    .filter((r) => r.testId);
  for (const part of chunks(runs, 500)) await ctx.db.insert(ciTestRuns).values(part);
  const touched = [...new Set(ids.values())];
  if (sha) await detectFlaky(ctx, touched, sha, c.ts);
  await refreshTestStats(ctx, touched, now);
  return runs.length;
}

async function detectFlaky(ctx: Ctx, testIds: string[], sha: string, ts: number): Promise<void> {
  const settings = await ciSettings(ctx);
  const at = new Date(ts).toISOString();
  const windowStart = new Date(ts - settings.flakyWindowDays * DAY).toISOString();
  for (const part of chunks(testIds, 500)) {
    const found = await query<{ test_id: string }>(
      ctx,
      sql`select test_id from ci_test_runs
          where sha = ${sha} and ${idIn(sql`test_id`, part)}
          group by test_id
          having bool_or(status = 'passed') and bool_or(status = 'failed') and bool_or(not flaky and status in ('passed', 'failed'))`,
    );
    const flaky = found.map((r) => r.test_id);
    if (!flaky.length) continue;
    await ctx.db.execute(sql`
      update ci_test_runs set flaky = true
      where sha = ${sha} and status in ('passed', 'failed') and not flaky and ${idIn(sql`test_id`, flaky)}`);
    await ctx.db.execute(sql`
      update ci_tests set
        flaky_since = case when flaky_since is null or last_flake_at is null or last_flake_at < ${windowStart}::timestamptz then ${at}::timestamptz else flaky_since end,
        last_flake_at = greatest(coalesce(last_flake_at, ${at}::timestamptz), ${at}::timestamptz)
      where ${idIn(sql`id`, flaky)}`);
  }
}

/** Recomputes run, failure and flake counts and rates over the flaky window. */
export async function refreshTestStats(ctx: Ctx, testIds: string[], now = Date.now()): Promise<void> {
  const settings = await ciSettings(ctx);
  const since = new Date(now - settings.flakyWindowDays * DAY).toISOString();
  for (const part of chunks(testIds, 500)) {
    await ctx.db.execute(sql`
      update ci_tests t set
        runs = s.runs,
        failures = s.failures,
        flakes = s.flakes,
        failure_rate = case when s.runs > 0 then s.failures::float8 / s.runs else 0 end,
        flake_rate = case when s.runs > 0 then s.flakes::float8 / s.runs else 0 end,
        avg_duration_ms = s.avg_ms
      from (
        select test_id,
          count(*) filter (where status <> 'skipped') as runs,
          count(*) filter (where status = 'failed') as failures,
          count(*) filter (where flaky and status = 'failed') as flakes,
          avg(duration_ms) filter (where status <> 'skipped') as avg_ms
        from ci_test_runs
        where ${idIn(sql`test_id`, part)} and ts >= ${since}::timestamptz
        group by test_id
      ) s
      where t.id = s.test_id`);
  }
}

// ---------------------------------------------------------------- finalization: traces and metrics

/** Settles runs whose completion event never came: every job finished and nothing moved for a while. */
async function settleStaleRuns(ctx: Ctx, now: number): Promise<void> {
  const cutoff = new Date(now - STALE_RUN_MS).toISOString();
  const stale = await query<{ id: string }>(
    ctx,
    sql`select r.id from ci_pipeline_runs r
        where r.status in ('running', 'blocked') and r.updated_at < ${cutoff}::timestamptz
          and exists (select 1 from ci_jobs j where j.pipeline_run_id = r.id)
          and not exists (select 1 from ci_jobs j where j.pipeline_run_id = r.id and (j.status not in ('success','failed','canceled','skipped') or j.updated_at >= ${cutoff}::timestamptz))
        limit 100`,
  );
  for (const { id } of stale) {
    const jobs = await ctx.db.select().from(ciJobs).where(eq(ciJobs.pipelineRunId, id));
    const status: CiStatus = jobs.some((j) => j.status === 'failed' && !j.allowFailure)
      ? 'failed'
      : jobs.some((j) => j.status === 'canceled')
        ? 'canceled'
        : jobs.every((j) => j.status === 'skipped')
          ? 'skipped'
          : 'success';
    const starts = jobs.map((j) => j.startedAt?.getTime()).filter((v): v is number => v !== undefined);
    const ends = jobs.map((j) => j.finishedAt?.getTime()).filter((v): v is number => v !== undefined);
    await ctx.db
      .update(ciPipelineRuns)
      .set({
        status,
        startedAt: sql`coalesce(${ciPipelineRuns.startedAt}, ${starts.length ? new Date(Math.min(...starts)).toISOString() : null}::timestamptz)`,
        finishedAt: new Date(ends.length ? Math.max(...ends) : now),
        updatedAt: new Date(now),
      })
      .where(eq(ciPipelineRuns.id, id));
    await refreshDurations(ctx, id);
  }
}

const RESULT: Record<string, string> = { success: 'success', failed: 'failure', canceled: 'cancellation', skipped: 'skip', running: 'running', blocked: 'blocked' };

const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));

export const ciTraceId = (runRowId: string) => hexId(16, 'ci', runRowId);
export const ciJobSpanId = (jobRowId: string) => hexId(8, 'ci-job', jobRowId);

/** The pipeline run as a trace: pipeline root span → job spans → step spans (OTel CICD attributes). */
export function runSpans(run: CiRunRow, jobs: CiJobRow[]): SpanInput[] {
  const traceId = ciTraceId(run.id);
  const rootId = hexId(8, 'ci-run', run.id);
  const service = `ci:${run.repo}`;
  const runStart = (run.startedAt ?? run.queuedAt).getTime();
  const runEnd = Math.max(runStart, (run.finishedAt ?? run.updatedAt).getTime());
  const common = clean({
    'cicd.pipeline.name': run.pipeline,
    'cicd.pipeline.run.id': run.runId,
    'vcs.repository.url.full': run.repoUrl,
    'vcs.ref.head.name': run.branch ?? run.tag,
    'vcs.ref.head.revision': run.sha,
    'ci.provider.name': run.provider,
  });
  const spans: SpanInput[] = [
    {
      traceId,
      spanId: rootId,
      service,
      name: 'ci.pipeline',
      resource: run.pipeline,
      kind: 'internal',
      startUs: runStart * 1000,
      durationUs: (runEnd - runStart) * 1000,
      // Failures show on the job spans; an error root span would open an error-tracking issue.
      status: run.status === 'success' ? 'ok' : 'unset',
      attributes: clean({
        ...common,
        'cicd.pipeline.result': RESULT[run.status],
        'cicd.pipeline.run.attempt': run.attempt,
        'cicd.pipeline.run.number': run.number,
        'cicd.pipeline.run.url.full': run.url,
        'cicd.pipeline.trigger': run.trigger,
        'ci.queue_time_ms': run.queueMs,
        'vcs.change.id': run.prNumber,
        'vcs.ref.head.default': run.defaultBranch,
        'git.commit.message': run.commitMessage,
        'git.commit.author.name': run.author,
      }),
      resourceAttributes: clean({ 'service.name': service, 'ci.provider.name': run.provider }),
      events: [],
      links: [],
    },
  ];
  for (const j of jobs) {
    const start = j.startedAt?.getTime() ?? null;
    if (start === null) continue;
    const end = Math.max(start, (j.finishedAt ?? j.updatedAt).getTime());
    const jobId = ciJobSpanId(j.id);
    const failed = j.status === 'failed' && !j.allowFailure;
    spans.push({
      traceId,
      spanId: jobId,
      parentSpanId: rootId,
      service,
      name: 'ci.job',
      resource: j.name,
      kind: 'internal',
      startUs: start * 1000,
      durationUs: (end - start) * 1000,
      status: failed ? 'error' : j.status === 'success' ? 'ok' : 'unset',
      statusMessage: failed ? (j.failureReason ?? 'Job failed') : undefined,
      attributes: clean({
        ...common,
        'cicd.pipeline.task.name': j.name,
        'cicd.pipeline.task.run.id': j.externalId,
        'cicd.pipeline.task.run.url.full': j.url,
        'cicd.pipeline.task.run.result': RESULT[j.status],
        'cicd.pipeline.task.stage': j.stage,
        'cicd.worker.name': j.runner,
        'ci.queue_time_ms': j.queueMs,
        'ci.job.allow_failure': j.allowFailure || undefined,
      }),
      resourceAttributes: clean({ 'service.name': service }),
      events: [],
      links: [],
    });
    j.steps.forEach((st, i) => {
      if (st.startedAt === null) return;
      const stEnd = Math.max(st.startedAt, st.finishedAt ?? st.startedAt);
      spans.push({
        traceId,
        spanId: hexId(8, 'ci-step', j.id, st.number ?? i),
        parentSpanId: jobId,
        service,
        name: 'ci.step',
        resource: st.name,
        kind: 'internal',
        startUs: st.startedAt * 1000,
        durationUs: (stEnd - st.startedAt) * 1000,
        status: st.status === 'failed' ? 'error' : st.status === 'success' ? 'ok' : 'unset',
        attributes: clean({ ...common, 'cicd.pipeline.task.name': j.name, 'ci.step.name': st.name, 'ci.step.number': st.number, 'cicd.pipeline.task.run.result': RESULT[st.status] }),
        resourceAttributes: clean({ 'service.name': service }),
        events: [],
        links: [],
      });
    });
  }
  return spans;
}

/** Low-cardinality CI metrics of a finished run (no run ids in tags). */
export async function runMetrics(ctx: Ctx, run: CiRunRow, jobs: CiJobRow[]): Promise<MetricSampleInput[]> {
  const at = (run.finishedAt ?? run.updatedAt).getTime();
  const base: Record<string, string> = { provider: run.provider, repo: run.repo, pipeline: run.pipeline };
  if (run.defaultBranch !== null) base.default_branch = String(run.defaultBranch);
  const runTags = { ...base, status: run.status, ...(run.branch ? { branch: run.branch } : {}) };
  const samples: MetricSampleInput[] = [{ name: 'ci.pipeline.runs', kind: 'count', timestamp: at, value: 1, tags: runTags }];
  if (run.durationMs !== null) samples.push({ name: 'ci.pipeline.duration', kind: 'distribution', timestamp: at, value: run.durationMs / 1000, observations: [run.durationMs / 1000], tags: runTags, unit: 'second' });
  for (const j of jobs) {
    const tags = { ...base, job: j.name, status: j.status };
    const jAt = (j.finishedAt ?? run.finishedAt ?? run.updatedAt).getTime();
    if (j.durationMs !== null) samples.push({ name: 'ci.job.duration', kind: 'distribution', timestamp: jAt, value: j.durationMs / 1000, observations: [j.durationMs / 1000], tags, unit: 'second' });
    if (j.queueMs !== null) samples.push({ name: 'ci.job.queue_time', kind: 'distribution', timestamp: jAt, value: j.queueMs / 1000, observations: [j.queueMs / 1000], tags: { ...base, job: j.name }, unit: 'second' });
  }
  const tests = await query<{ status: string; n: number | string; durations: number[] | null }>(
    ctx,
    sql`select status, count(*) as n, array_agg(duration_ms) filter (where duration_ms is not null) as durations
        from ci_test_runs where pipeline_run_id = ${run.id} group by status`,
  );
  const durations: number[] = [];
  for (const t of tests) {
    samples.push({ name: 'ci.test.runs', kind: 'count', timestamp: at, value: Number(t.n), tags: { ...base, status: t.status } });
    if (t.status !== 'skipped') for (const d of t.durations ?? []) durations.push(Number(d) / 1000);
  }
  if (durations.length) {
    const obs = durations.slice(0, 10_000);
    samples.push({ name: 'ci.test.duration', kind: 'distribution', timestamp: at, value: obs[0]!, observations: obs, tags: base, unit: 'second' });
  }
  return samples;
}

/** Writes traces and metrics for runs that finished a little while ago (late job events settle first). */
export async function finalizeCiRuns(ctx: Ctx, now = Date.now()): Promise<number> {
  await settleStaleRuns(ctx, now);
  const ready = await ctx.db
    .select()
    .from(ciPipelineRuns)
    .where(and(inArray(ciPipelineRuns.status, TERMINAL_CI), isNull(ciPipelineRuns.traceWrittenAt), lte(ciPipelineRuns.finishedAt, new Date(now - FINALIZE_DELAY_MS))))
    .orderBy(asc(ciPipelineRuns.finishedAt))
    .limit(50);
  for (const run of ready) {
    const jobs = await ctx.db.select().from(ciJobs).where(eq(ciJobs.pipelineRunId, run.id)).orderBy(asc(ciJobs.startedAt));
    // Runs read from a trace (OpenTelemetry CI/CD spans) already have one: link it, write nothing.
    let traceId: string | null = run.traceId;
    if (!traceId) {
      const spans = runSpans(run, jobs);
      const written = await writeSpans(ctx, spans);
      if (written.accepted > 0) traceId = ciTraceId(run.id);
      usageMeter(ctx).record('spans', 'devtools', spans.length, 0, written.rejected, now);
    }
    if (!run.metricsEmitted) {
      const samples = await runMetrics(ctx, run, jobs);
      await ingestMetrics(ctx, samples, METRIC_OPTS(now));
      usageMeter(ctx).record('metrics', 'devtools', samples.length, 0, 0, now);
    }
    await ctx.db.update(ciPipelineRuns).set({ traceId, traceWrittenAt: new Date(now), metricsEmitted: true }).where(eq(ciPipelineRuns.id, run.id));
  }
  return ready.length;
}

// ---------------------------------------------------------------- retention

export async function purgeCi(ctx: Ctx, now = Date.now()): Promise<void> {
  const s = await ciSettings(ctx);
  const cutoff = new Date(now - s.retentionDays * DAY);
  await ctx.db.delete(ciPipelineRuns).where(lt(ciPipelineRuns.queuedAt, cutoff));
  await ctx.db.delete(ciTestRuns).where(lt(ciTestRuns.ts, cutoff));
  await ctx.db.execute(sql`
    delete from ci_pipeline_runs where id in (
      select id from (select id, row_number() over (partition by repo order by queued_at desc) as rn from ci_pipeline_runs) x
      where x.rn > ${s.maxRunsPerRepo})`);
  await ctx.db.execute(sql`
    delete from ci_test_runs where id in (
      select id from (select id, row_number() over (partition by repo order by ts desc, id desc) as rn from ci_test_runs) x
      where x.rn > ${s.maxTestRunsPerRepo})`);
  await ctx.db.delete(ciTests).where(lt(ciTests.lastSeenAt, cutoff));
}
