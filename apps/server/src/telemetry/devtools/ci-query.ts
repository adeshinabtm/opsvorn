// Read side of CI Visibility: pipelines, runs, run detail, slow jobs and tests.
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { ciJobs, ciPipelineRuns, ciTestRuns, ciTests } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import type {
  CiJob,
  CiPipelineList,
  CiPipelineSummary,
  CiRun,
  CiRunDetail,
  CiRunList,
  CiSlowJob,
  CiStatus,
  CiTestDetail,
  CiTestRun,
  CiTestStatus,
  CiTestSummary,
} from '../../shared/devtools';
import { query } from '../metrics/db';
import { ciJobSpanId, type CiJobRow, type CiRunRow } from './ci';
import { OTEL_CI_PROVIDER } from './otel-ci';
import { commitUrl } from './repo';
import { DAY, isoOrNull } from './util';

export interface CiFilter {
  from?: number;
  to?: number;
  providers?: string[];
  repos?: string[];
  pipelines?: string[];
  branches?: string[];
  statuses?: string[];
  defaultBranch?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

const likeEscape = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function runWhere(f: CiFilter): SQL | undefined {
  const r = ciPipelineRuns;
  const conds: Array<SQL | undefined> = [];
  if (f.from !== undefined) conds.push(gte(r.queuedAt, new Date(f.from)));
  if (f.to !== undefined) conds.push(lt(r.queuedAt, new Date(f.to)));
  if (f.providers?.length) conds.push(inArray(r.provider, f.providers));
  if (f.repos?.length) conds.push(inArray(r.repo, f.repos));
  if (f.pipelines?.length) conds.push(inArray(r.pipeline, f.pipelines));
  if (f.branches?.length) conds.push(inArray(r.branch, f.branches));
  if (f.statuses?.length) conds.push(inArray(r.status, f.statuses));
  if (f.defaultBranch !== undefined) conds.push(eq(r.defaultBranch, f.defaultBranch));
  if (f.q?.trim()) {
    const like = likeEscape(f.q.trim());
    conds.push(or(ilike(r.pipeline, like), ilike(r.sha, like), ilike(r.author, like), ilike(r.commitMessage, like), ilike(r.branch, like)));
  }
  return conds.length ? and(...conds) : undefined;
}

export function toCiRun(r: CiRunRow, counts?: { jobCount: number; failedJobs: number }): CiRun {
  return {
    id: r.id,
    provider: r.provider,
    repo: r.repo,
    repoUrl: r.repoUrl,
    pipeline: r.pipeline,
    runId: r.runId,
    attempt: r.attempt,
    number: r.number,
    branch: r.branch,
    tag: r.tag,
    sha: r.sha,
    trigger: r.trigger,
    status: r.status as CiStatus,
    queuedAt: r.queuedAt.toISOString(),
    startedAt: isoOrNull(r.startedAt),
    finishedAt: isoOrNull(r.finishedAt),
    durationMs: r.durationMs,
    queueMs: r.queueMs,
    url: r.url,
    author: r.author,
    commitMessage: r.commitMessage,
    prNumber: r.prNumber,
    defaultBranch: r.defaultBranch === true,
    traceId: r.traceWrittenAt ? r.traceId : null,
    jobCount: counts?.jobCount ?? 0,
    failedJobs: counts?.failedJobs ?? 0,
  };
}

/** `sourceTrace`: the run was read from a trace whose job spans are the jobs' external ids. */
export function toCiJob(j: CiJobRow, traced: boolean, sourceTrace = false): CiJob {
  return {
    id: j.id,
    externalId: j.externalId,
    name: j.name,
    stage: j.stage,
    status: j.status as CiStatus,
    queuedAt: isoOrNull(j.queuedAt),
    startedAt: isoOrNull(j.startedAt),
    finishedAt: isoOrNull(j.finishedAt),
    durationMs: j.durationMs,
    queueMs: j.queueMs,
    runner: j.runner,
    url: j.url,
    steps: j.steps,
    failureReason: j.failureReason,
    allowFailure: j.allowFailure,
    spanId: traced && j.startedAt ? (sourceTrace ? j.externalId : ciJobSpanId(j.id)) : null,
  };
}

const jobCounts = {
  // Written fully qualified: drizzle drops the table prefix from columns inside selection SQL on single-table queries,
  // which would silently bind `id` to the subquery's own table.
  jobCount: sql<number>`(select count(*)::int from ci_jobs j where j.pipeline_run_id = "ci_pipeline_runs"."id")`,
  failedJobs: sql<number>`(select count(*)::int from ci_jobs j where j.pipeline_run_id = "ci_pipeline_runs"."id" and j.status = 'failed' and not j.allow_failure)`,
};

export async function listRuns(ctx: Ctx, f: CiFilter): Promise<CiRunList> {
  const where = runWhere(f);
  const rows = await ctx.db
    .select({ run: ciPipelineRuns, ...jobCounts })
    .from(ciPipelineRuns)
    .where(where)
    .orderBy(desc(ciPipelineRuns.queuedAt))
    .limit(Math.min(Math.max(f.limit ?? 50, 1), 500))
    .offset(Math.max(0, f.offset ?? 0));
  const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(ciPipelineRuns).where(where);
  return { runs: rows.map((r) => toCiRun(r.run, { jobCount: Number(r.jobCount), failedJobs: Number(r.failedJobs) })), total: Number(count?.n ?? 0) };
}

const pipelineKey = (provider: string, repo: string, pipeline: string) => `${provider}|${repo}|${pipeline}`;

export async function listPipelines(ctx: Ctx, f: CiFilter): Promise<CiPipelineList> {
  const from = f.from ?? Date.now() - 30 * DAY;
  const filter: CiFilter = { ...f, from };
  const where = runWhere(filter) ?? sql`true`;
  const stats = await query<{
    provider: string;
    repo: string;
    pipeline: string;
    runs: string;
    ok: string;
    failures: string;
    finished: string;
    p50: number | null;
    p95: number | null;
    repo_url: string | null;
    has_default: boolean | null;
    default_branch: string | null;
    last_at: string | Date;
  }>(
    ctx,
    sql`select provider, repo, pipeline, count(*) as runs,
          count(*) filter (where status = 'success') as ok,
          count(*) filter (where status = 'failed') as failures,
          count(*) filter (where status in ('success', 'failed')) as finished,
          percentile_cont(0.5) within group (order by duration_ms) filter (where status in ('success', 'failed')) as p50,
          percentile_cont(0.95) within group (order by duration_ms) filter (where status in ('success', 'failed')) as p95,
          max(repo_url) as repo_url,
          bool_or(default_branch) as has_default,
          (array_agg(branch order by queued_at desc) filter (where default_branch))[1] as default_branch,
          max(queued_at) as last_at
        from ci_pipeline_runs where ${where}
        group by provider, repo, pipeline
        order by bool_or(default_branch) desc nulls last, max(queued_at) desc
        limit ${Math.min(Math.max(f.limit ?? 200, 1), 500)}`,
  );
  const recentRows = stats.length
    ? await query<{ id: string; rn: number }>(
        ctx,
        sql`select id, rn from (
              select id, row_number() over (partition by provider, repo, pipeline order by (default_branch is true) desc, queued_at desc) as rn,
                provider, repo, pipeline from ci_pipeline_runs where ${where}
            ) x where rn <= 30`,
      )
    : [];
  const runRows = recentRows.length
    ? await ctx.db
        .select({ run: ciPipelineRuns, ...jobCounts })
        .from(ciPipelineRuns)
        .where(inArray(ciPipelineRuns.id, recentRows.map((r) => r.id)))
        .orderBy(desc(ciPipelineRuns.queuedAt))
    : [];
  const byKey = new Map<string, Array<(typeof runRows)[number]>>();
  for (const r of runRows) {
    const k = pipelineKey(r.run.provider, r.run.repo, r.run.pipeline);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k)!.push(r);
  }
  const pipelines: CiPipelineSummary[] = [];
  for (const s of stats) {
    const key = pipelineKey(s.provider, s.repo, s.pipeline);
    const runs = byKey.get(key) ?? [];
    // Default-branch runs first, newest first.
    runs.sort((a, b) => Number(b.run.defaultBranch === true) - Number(a.run.defaultBranch === true) || b.run.queuedAt.getTime() - a.run.queuedAt.getTime());
    const last = runs[0];
    if (!last) continue;
    const ordered = [...runs].sort((a, b) => a.run.queuedAt.getTime() - b.run.queuedAt.getTime());
    const finished = Number(s.finished);
    pipelines.push({
      key,
      provider: s.provider,
      repo: s.repo,
      repoUrl: s.repo_url,
      pipeline: s.pipeline,
      service: null,
      defaultBranch: s.default_branch,
      runs: Number(s.runs),
      successRate: finished ? Number(s.ok) / finished : null,
      failures: Number(s.failures),
      p50DurationMs: s.p50 === null ? null : Math.round(Number(s.p50)),
      p95DurationMs: s.p95 === null ? null : Math.round(Number(s.p95)),
      lastRun: toCiRun(last.run, { jobCount: Number(last.jobCount), failedJobs: Number(last.failedJobs) }),
      durations: ordered.filter((r) => r.run.durationMs !== null && (r.run.status === 'success' || r.run.status === 'failed')).map((r) => [r.run.queuedAt.getTime(), r.run.durationMs!]),
      recent: ordered.slice(-20).map((r) => r.run.status as CiStatus),
    });
  }
  return { pipelines, facets: await ciFacets(ctx) };
}

export async function ciFacets(ctx: Ctx): Promise<CiPipelineList['facets']> {
  const [row] = await query<{ providers: string[] | null; repos: string[] | null; branches: string[] | null }>(
    ctx,
    sql`select (select array_agg(distinct provider) from ci_pipeline_runs) as providers,
          (select array_agg(distinct repo) from ci_pipeline_runs) as repos,
          (select array_agg(branch) from (select branch from ci_pipeline_runs where branch is not null
             group by branch order by max(queued_at) desc limit 100) b) as branches`,
  );
  const sorted = (v: string[] | null | undefined) => [...(v ?? [])].sort((a, b) => a.localeCompare(b));
  return { providers: sorted(row?.providers), repos: sorted(row?.repos), branches: row?.branches ?? [] };
}

type TestRunJoin = { tr: typeof ciTestRuns.$inferSelect; suite: string; name: string; file: string | null; runId: string | null; pipeline: string | null; jobName: string | null };

function toTestRun(r: TestRunJoin): CiTestRun {
  return {
    id: r.tr.id,
    testId: r.tr.testId,
    suite: r.suite,
    name: r.name,
    file: r.file,
    ts: r.tr.ts.toISOString(),
    status: r.tr.status as CiTestStatus,
    durationMs: r.tr.durationMs,
    errorType: (r.tr.errorType as CiTestRun['errorType']) ?? null,
    error: r.tr.error,
    sha: r.tr.sha,
    branch: r.tr.branch,
    flaky: r.tr.flaky,
    runId: r.runId,
    pipeline: r.pipeline,
    jobName: r.jobName,
  };
}

function testRunsQuery(ctx: Ctx) {
  return ctx.db
    .select({
      tr: ciTestRuns,
      suite: ciTests.suite,
      name: ciTests.name,
      file: ciTests.file,
      runId: ciPipelineRuns.id,
      pipeline: ciPipelineRuns.pipeline,
      jobName: ciJobs.name,
    })
    .from(ciTestRuns)
    .innerJoin(ciTests, eq(ciTests.id, ciTestRuns.testId))
    .leftJoin(ciPipelineRuns, eq(ciPipelineRuns.id, ciTestRuns.pipelineRunId))
    .leftJoin(ciJobs, eq(ciJobs.id, ciTestRuns.jobId));
}

export async function runDetail(ctx: Ctx, id: string): Promise<CiRunDetail> {
  const [run] = await ctx.db.select({ run: ciPipelineRuns, ...jobCounts }).from(ciPipelineRuns).where(eq(ciPipelineRuns.id, id));
  if (!run) throw notFound('Pipeline run');
  const r = run.run;
  const traced = r.traceWrittenAt !== null && r.traceId !== null;
  const jobs = await ctx.db
    .select()
    .from(ciJobs)
    .where(eq(ciJobs.pipelineRunId, id))
    .orderBy(sql`${ciJobs.startedAt} asc nulls last`, asc(ciJobs.queuedAt), asc(ciJobs.name));
  const attempts = await ctx.db
    .select({ id: ciPipelineRuns.id, attempt: ciPipelineRuns.attempt, status: ciPipelineRuns.status, durationMs: ciPipelineRuns.durationMs, queuedAt: ciPipelineRuns.queuedAt })
    .from(ciPipelineRuns)
    .where(and(eq(ciPipelineRuns.provider, r.provider), eq(ciPipelineRuns.repo, r.repo), eq(ciPipelineRuns.runId, r.runId)))
    .orderBy(asc(ciPipelineRuns.attempt));
  const [counts] = await query<{ total: string; passed: string; failed: string; skipped: string; flaky: string }>(
    ctx,
    sql`select count(*) as total, count(*) filter (where status = 'passed') as passed, count(*) filter (where status = 'failed') as failed,
          count(*) filter (where status = 'skipped') as skipped, count(*) filter (where flaky) as flaky
        from ci_test_runs where pipeline_run_id = ${id}`,
  );
  const failures = await testRunsQuery(ctx)
    .where(and(eq(ciTestRuns.pipelineRunId, id), eq(ciTestRuns.status, 'failed')))
    .orderBy(asc(ciTests.suite), asc(ciTests.name))
    .limit(200);
  return {
    run: toCiRun(r, { jobCount: Number(run.jobCount), failedJobs: Number(run.failedJobs) }),
    jobs: jobs.map((j) => toCiJob(j, traced, r.provider === OTEL_CI_PROVIDER)),
    attempts: attempts.map((a) => ({ id: a.id, attempt: a.attempt, status: a.status as CiStatus, durationMs: a.durationMs, queuedAt: a.queuedAt.toISOString() })),
    tests: {
      total: Number(counts?.total ?? 0),
      passed: Number(counts?.passed ?? 0),
      failed: Number(counts?.failed ?? 0),
      skipped: Number(counts?.skipped ?? 0),
      flaky: Number(counts?.flaky ?? 0),
      failures: failures.map(toTestRun),
    },
    commitUrl: commitUrl(r.repoUrl, r.sha, r.provider),
    traced,
  };
}

export async function slowJobs(ctx: Ctx, f: CiFilter): Promise<CiSlowJob[]> {
  const from = f.from ?? Date.now() - 30 * DAY;
  const where = runWhere({ ...f, from }) ?? sql`true`;
  const rows = await query<{ repo: string; pipeline: string; name: string; runs: string; failures: string; p50: number | null; p95: number | null; queue: number | null; last_run: string }>(
    ctx,
    sql`select ci_pipeline_runs.repo, ci_pipeline_runs.pipeline, j.name, count(*) as runs,
          count(*) filter (where j.status = 'failed') as failures,
          percentile_cont(0.5) within group (order by j.duration_ms) as p50,
          percentile_cont(0.95) within group (order by j.duration_ms) as p95,
          avg(j.queue_ms) as queue,
          (array_agg(ci_pipeline_runs.id order by ci_pipeline_runs.queued_at desc))[1] as last_run
        from ci_jobs j join ci_pipeline_runs on ci_pipeline_runs.id = j.pipeline_run_id
        where ${where} and j.duration_ms is not null
        group by ci_pipeline_runs.repo, ci_pipeline_runs.pipeline, j.name
        order by p95 desc nulls last limit ${Math.min(Math.max(f.limit ?? 25, 1), 200)}`,
  );
  return rows.map((r) => ({
    repo: r.repo,
    pipeline: r.pipeline,
    name: r.name,
    runs: Number(r.runs),
    failures: Number(r.failures),
    p50Ms: r.p50 === null ? null : Math.round(Number(r.p50)),
    p95Ms: r.p95 === null ? null : Math.round(Number(r.p95)),
    avgQueueMs: r.queue === null ? null : Math.round(Number(r.queue)),
    lastRunId: r.last_run,
  }));
}

// ---------------------------------------------------------------- tests

export type TestView = 'flaky' | 'failing' | 'slowest' | 'all';

export interface TestFilter {
  repos?: string[];
  view?: TestView;
  q?: string;
  limit?: number;
}

type TestRow = typeof ciTests.$inferSelect;

export function toTestSummary(t: TestRow, now = Date.now()): CiTestSummary {
  return {
    id: t.id,
    repo: t.repo,
    suite: t.suite,
    name: t.name,
    file: t.file,
    service: t.service,
    lastStatus: t.lastStatus as CiTestStatus,
    runs: t.runs,
    failures: t.failures,
    flakes: t.flakes,
    failureRate: t.failureRate,
    flakeRate: t.flakeRate,
    avgDurationMs: t.avgDurationMs,
    flakySince: isoOrNull(t.flakySince),
    lastFlakeAt: isoOrNull(t.lastFlakeAt),
    newFlaky: t.flakySince !== null && t.flakySince.getTime() >= now - 7 * DAY,
    quarantined: t.quarantined,
    lastSeenAt: t.lastSeenAt.toISOString(),
  };
}

export async function listTests(ctx: Ctx, f: TestFilter, now = Date.now()): Promise<CiTestSummary[]> {
  const t = ciTests;
  const conds: Array<SQL | undefined> = [];
  if (f.repos?.length) conds.push(inArray(t.repo, f.repos));
  if (f.q?.trim()) {
    const like = likeEscape(f.q.trim());
    conds.push(or(ilike(t.name, like), ilike(t.suite, like), ilike(t.file, like)));
  }
  const view = f.view ?? 'all';
  let order: SQL[];
  if (view === 'flaky') {
    conds.push(isNotNull(t.lastFlakeAt), gte(t.lastFlakeAt, new Date(now - 30 * DAY)));
    order = [sql`${t.flakeRate} desc`, sql`${t.lastFlakeAt} desc`];
  } else if (view === 'failing') {
    conds.push(eq(t.lastStatus, 'failed'), eq(t.quarantined, false));
    order = [sql`${t.lastSeenAt} desc`];
  } else if (view === 'slowest') {
    conds.push(isNotNull(t.avgDurationMs));
    order = [sql`${t.avgDurationMs} desc`];
  } else {
    order = [sql`${t.lastSeenAt} desc`, asc(t.suite), asc(t.name)];
  }
  const rows = await ctx.db
    .select()
    .from(t)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(...order)
    .limit(Math.min(Math.max(f.limit ?? 100, 1), 500));
  return rows.map((r) => toTestSummary(r, now));
}

/** Most recent failed test results. */
export async function recentFailures(ctx: Ctx, f: { repos?: string[]; limit?: number }): Promise<CiTestRun[]> {
  const conds: Array<SQL | undefined> = [eq(ciTestRuns.status, 'failed')];
  if (f.repos?.length) conds.push(inArray(ciTestRuns.repo, f.repos));
  const rows = await testRunsQuery(ctx)
    .where(and(...conds))
    .orderBy(desc(ciTestRuns.ts), desc(ciTestRuns.id))
    .limit(Math.min(Math.max(f.limit ?? 50, 1), 500));
  return rows.map(toTestRun);
}

export async function testDetail(ctx: Ctx, id: string, now = Date.now()): Promise<CiTestDetail> {
  const [t] = await ctx.db.select().from(ciTests).where(eq(ciTests.id, id));
  if (!t) throw notFound('Test');
  const history = await testRunsQuery(ctx).where(eq(ciTestRuns.testId, id)).orderBy(desc(ciTestRuns.ts), desc(ciTestRuns.id)).limit(200);
  return { test: toTestSummary(t, now), history: history.map(toTestRun) };
}

export async function setQuarantined(ctx: Ctx, id: string, quarantined: boolean): Promise<CiTestSummary> {
  const [t] = await ctx.db.update(ciTests).set({ quarantined }).where(eq(ciTests.id, id)).returning();
  if (!t) throw notFound('Test');
  return toTestSummary(t);
}
