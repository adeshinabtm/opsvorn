// CI Visibility end to end: GitHub Actions runs assembled from out-of-order workflow events, the
// pipelines intake with tests and flaky detection, JUnit uploads (including hostile XML), runs
// written as traces with ci.* metrics, list/summary queries and retention.
import zlib from 'node:zlib';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ciPipelineRuns, ciTestRuns, ciTests, metricPoints, metricSeries, spans } from '../src/db/schema';
import type { CiPipelineList, CiRunDetail, CiRunList, CiSlowJob, CiTestDetail, CiTestRun, CiTestSummary } from '../src/shared/devtools';
import { ciJobSpanId, ciTraceId, finalizeCiRuns, purgeCi } from '../src/telemetry/devtools/ci';
import { junitTimeMs, parseJunit, XmlError } from '../src/telemetry/devtools/junit';
import { ciSettings, saveCiSettings } from '../src/telemetry/devtools/settings';
import { connect, deliver, HOUR, iso, shaOf, type Connected } from './devtools-helpers';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const SEC = 1000;
const MIN = 60_000;
const NOW = Date.now();
/** Start of the first run: three hours ago, on the minute. */
const T0 = Math.floor((NOW - 3 * HOUR) / MIN) * MIN;

let h: Harness;
let gh: Connected;

beforeAll(async () => {
  h = await bootIntake();
  gh = await connect(h, 'github', { name: 'acme' });
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const ctx = () => h.opsvorn.ctx;

// ---------------------------------------------------------------- GitHub Actions payloads

const REPO = { id: 7, name: 'checkout', full_name: 'acme/checkout', html_url: 'https://github.com/acme/checkout', default_branch: 'main' };
const RUN_ID = 7_001;
const SHA = shaOf('checkout:ci');

function workflowRun(action: string, o: { attempt?: number; status: string; conclusion?: string; startedAt: number; updatedAt: number }): Json {
  return {
    action,
    workflow_run: {
      id: RUN_ID,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      run_number: 42,
      run_attempt: o.attempt ?? 1,
      event: 'push',
      head_branch: 'main',
      head_sha: SHA,
      status: o.status,
      conclusion: o.conclusion ?? null,
      created_at: iso(T0),
      run_started_at: iso(o.startedAt),
      updated_at: iso(o.updatedAt),
      html_url: `https://github.com/acme/checkout/actions/runs/${RUN_ID}`,
      triggering_actor: { login: 'octo' },
      head_commit: { message: 'Add cart totals\n\nWith a longer body' },
      pull_requests: [],
    },
    repository: REPO,
    sender: { login: 'octo' },
  };
}

interface StepSpec {
  name: string;
  conclusion: string;
  from: number;
  to: number;
}

function workflowJob(
  action: string,
  o: { id: number; name: string; attempt?: number; status: string; conclusion?: string; createdAt: number; startedAt?: number; completedAt?: number; steps?: StepSpec[] },
): Json {
  return {
    action,
    workflow_job: {
      id: o.id,
      run_id: RUN_ID,
      run_attempt: o.attempt ?? 1,
      workflow_name: 'CI',
      name: o.name,
      head_branch: 'main',
      head_sha: SHA,
      status: o.status,
      conclusion: o.conclusion ?? null,
      created_at: iso(o.createdAt),
      started_at: iso(o.startedAt ?? o.createdAt),
      completed_at: o.completedAt ? iso(o.completedAt) : null,
      runner_name: 'gh-runner-1',
      html_url: `https://github.com/acme/checkout/actions/runs/${RUN_ID}/job/${o.id}`,
      steps: (o.steps ?? []).map((s, i) => ({ name: s.name, number: i + 1, status: 'completed', conclusion: s.conclusion, started_at: iso(s.from), completed_at: iso(s.to) })),
    },
    repository: REPO,
    sender: { login: 'octo' },
  };
}

const buildDone = workflowJob('completed', {
  id: 11,
  name: 'build',
  status: 'completed',
  conclusion: 'success',
  createdAt: T0 + 10 * SEC,
  startedAt: T0 + 30 * SEC,
  completedAt: T0 + 3 * MIN + 30 * SEC,
  steps: [
    { name: 'Set up job', conclusion: 'success', from: T0 + 30 * SEC, to: T0 + 35 * SEC },
    { name: 'Build', conclusion: 'success', from: T0 + 35 * SEC, to: T0 + 3 * MIN + 25 * SEC },
    { name: 'Complete job', conclusion: 'success', from: T0 + 3 * MIN + 25 * SEC, to: T0 + 3 * MIN + 30 * SEC },
  ],
});
const testSpec = { id: 12, name: 'test', createdAt: T0 + 3 * MIN + 30 * SEC, startedAt: T0 + 4 * MIN };
const testRunning = workflowJob('in_progress', { ...testSpec, status: 'in_progress' });
const testFailed = workflowJob('completed', {
  ...testSpec,
  status: 'completed',
  conclusion: 'failure',
  completedAt: T0 + 9 * MIN,
  steps: [
    { name: 'Set up job', conclusion: 'success', from: T0 + 4 * MIN, to: T0 + 4 * MIN + 5 * SEC },
    { name: 'Run tests', conclusion: 'failure', from: T0 + 4 * MIN + 5 * SEC, to: T0 + 8 * MIN + 55 * SEC },
    { name: 'Upload coverage', conclusion: 'skipped', from: T0 + 8 * MIN + 55 * SEC, to: T0 + 9 * MIN },
  ],
});

async function github(event: string, payload: Json): Promise<Json> {
  const res = await deliver(h, gh, payload, { event });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json() as Json;
}

async function runsOf(repo: string): Promise<CiRunList> {
  return h.api<CiRunList>('GET', `/ci/runs?repo=${encodeURIComponent(repo)}`);
}

const detail = (id: string) => h.api<CiRunDetail>('GET', `/ci/runs/${id}`);

let attempt1 = '';
let attempt2 = '';

describe('GitHub Actions runs', () => {
  it('assembles one run from workflow_job and workflow_run events in any order', async () => {
    await github('workflow_job', buildDone);
    await github('workflow_run', workflowRun('requested', { status: 'queued', startedAt: T0, updatedAt: T0 }));
    await github('workflow_job', testRunning);
    await github('workflow_job', testFailed);
    await github('workflow_run', workflowRun('completed', { status: 'completed', conclusion: 'failure', startedAt: T0, updatedAt: T0 + 9 * MIN + 10 * SEC }));
    // Late, out-of-order deliveries never reopen a finished run or job.
    await github('workflow_job', testRunning);
    await github('workflow_run', workflowRun('in_progress', { status: 'in_progress', startedAt: T0, updatedAt: T0 + 5 * MIN }));

    const list = await runsOf('acme/checkout');
    expect(list.total).toBe(1);
    attempt1 = list.runs[0]!.id;
    const d = await detail(attempt1);
    expect(d.run).toMatchObject({
      provider: 'github',
      repo: 'acme/checkout',
      pipeline: 'CI',
      runId: String(RUN_ID),
      attempt: 1,
      number: 42,
      branch: 'main',
      defaultBranch: true,
      sha: SHA,
      trigger: 'push',
      author: 'octo',
      commitMessage: 'Add cart totals',
      status: 'failed',
      queuedAt: iso(T0),
      startedAt: iso(T0),
      finishedAt: iso(T0 + 9 * MIN + 10 * SEC),
      durationMs: 9 * MIN + 10 * SEC,
      queueMs: 0,
      jobCount: 2,
      failedJobs: 1,
      traceId: null,
    });
    expect(d.traced).toBe(false);
    expect(d.commitUrl).toBe(`https://github.com/acme/checkout/commit/${SHA}`);
    expect(d.jobs.map((j) => j.name)).toEqual(['build', 'test']);
    const [build, test] = d.jobs;
    expect(build).toMatchObject({ status: 'success', durationMs: 3 * MIN, queueMs: 20 * SEC, runner: 'gh-runner-1', spanId: null });
    expect(build!.steps).toHaveLength(3);
    expect(test).toMatchObject({ status: 'failed', failureReason: 'failure', durationMs: 5 * MIN, queueMs: 30 * SEC });
    expect(test!.steps.map((s) => s.status)).toEqual(['success', 'failed', 'skipped']);
  });

  it('keeps each re-run attempt as its own run and lists the attempts', async () => {
    await github('workflow_job', workflowJob('completed', {
      id: 13,
      name: 'test',
      attempt: 2,
      status: 'completed',
      conclusion: 'success',
      createdAt: T0 + 30 * MIN + 10 * SEC,
      startedAt: T0 + 30 * MIN + 30 * SEC,
      completedAt: T0 + 35 * MIN + 30 * SEC,
      steps: [
        { name: 'Set up job', conclusion: 'success', from: T0 + 30 * MIN + 30 * SEC, to: T0 + 30 * MIN + 35 * SEC },
        { name: 'Run tests', conclusion: 'success', from: T0 + 30 * MIN + 35 * SEC, to: T0 + 35 * MIN + 30 * SEC },
      ],
    }));
    await github('workflow_run', workflowRun('completed', { attempt: 2, status: 'completed', conclusion: 'success', startedAt: T0 + 30 * MIN, updatedAt: T0 + 36 * MIN }));

    const list = await runsOf('acme/checkout');
    expect(list.total).toBe(2);
    attempt2 = list.runs.find((r) => r.attempt === 2)!.id;
    const d = await detail(attempt1);
    expect(d.attempts.map((a) => [a.attempt, a.status])).toEqual([
      [1, 'failed'],
      [2, 'success'],
    ]);
    // A re-run is queued when the attempt starts, not when the original run was created.
    expect((await detail(attempt2)).run).toMatchObject({ status: 'success', queuedAt: iso(T0 + 30 * MIN), durationMs: 6 * MIN, queueMs: 0, jobCount: 1 });
  });

  it('writes finished runs as traces with ci.* metrics, once', async () => {
    expect(await finalizeCiRuns(ctx(), NOW)).toBe(2);
    expect(await finalizeCiRuns(ctx(), NOW)).toBe(0);

    const d = await detail(attempt1);
    const traceId = ciTraceId(attempt1);
    expect(d.traced).toBe(true);
    expect(d.run.traceId).toBe(traceId);
    expect(d.jobs.map((j) => j.spanId)).toEqual(d.jobs.map((j) => ciJobSpanId(j.id)));

    const rows = await ctx().db.select().from(spans).where(eq(spans.traceId, traceId));
    const byName = (name: string) => rows.filter((s) => s.name === name);
    expect(rows).toHaveLength(1 + 2 + 6);
    const [root] = byName('ci.pipeline');
    expect(root).toMatchObject({ service: 'ci:acme/checkout', resource: 'CI', parentSpanId: null, status: 'unset', durationMs: 9 * MIN + 10 * SEC });
    expect(root!.attributes).toMatchObject({ 'cicd.pipeline.result': 'failure', 'cicd.pipeline.run.id': String(RUN_ID), 'vcs.ref.head.revision': SHA, 'cicd.pipeline.run.attempt': 1 });
    const jobs = byName('ci.job');
    expect(jobs.every((s) => s.parentSpanId === root!.spanId)).toBe(true);
    const failedJob = jobs.find((s) => s.resource === 'test')!;
    expect(failedJob).toMatchObject({ status: 'error', statusMessage: 'failure', spanId: ciJobSpanId(d.jobs[1]!.id) });
    expect(byName('ci.step').filter((s) => s.parentSpanId === failedJob.spanId).map((s) => [s.resource, s.status])).toEqual(
      expect.arrayContaining([
        ['Run tests', 'error'],
        ['Upload coverage', 'unset'],
      ]),
    );

    const trace = await h.api<{ rootSpanId: string; totalSpans: number }>('GET', `/apm/traces/${traceId}`);
    expect(trace).toMatchObject({ rootSpanId: root!.spanId, totalSpans: 9 });

    const metrics = await ctx()
      .db.select({ name: metricSeries.name, status: sql<string>`${metricSeries.tags} ->> 'status'`, n: sql<number>`sum(${metricPoints.count})::int`, total: sql<number>`sum(${metricPoints.sum})::float8` })
      .from(metricSeries)
      .innerJoin(metricPoints, eq(metricPoints.seriesId, metricSeries.id))
      .where(and(sql`${metricSeries.name} like 'ci.%'`, sql`${metricSeries.tags} ->> 'repo' = 'acme/checkout'`))
      .groupBy(metricSeries.name, sql`${metricSeries.tags} ->> 'status'`);
    const metric = (name: string, status?: string) => metrics.filter((m) => m.name === name && (status === undefined || m.status === status));
    expect(metric('ci.pipeline.runs', 'failed')[0]).toMatchObject({ total: 1 });
    expect(metric('ci.pipeline.runs', 'success')[0]).toMatchObject({ total: 1 });
    expect(metric('ci.pipeline.duration').reduce((s, m) => s + m.total, 0)).toBe(550 + 360);
    expect(metric('ci.job.duration').reduce((s, m) => s + m.n, 0)).toBe(3);
    expect(metric('ci.job.queue_time').reduce((s, m) => s + m.total, 0)).toBe(20 + 30 + 20);
    // Run ids never become metric tags.
    const tagKeys = await ctx().db.select({ tags: metricSeries.tags }).from(metricSeries).where(sql`${metricSeries.name} like 'ci.%'`);
    for (const { tags } of tagKeys) expect(Object.keys(tags as object)).not.toContain('run_id');
  });
});

// ---------------------------------------------------------------- pipelines intake, tests and flakes

const SEARCH = 'https://github.com/acme/search';
const S2 = shaOf('search:1');
const S3 = shaOf('search:2');
const A1 = T0 + 2 * HOUR;
const A2 = T0 + 2 * HOUR + 10 * MIN;

function searchRun(o: { runId: string; attempt: number; sha: string; at: number; status: string; tests: Json[] }): Json {
  return {
    repository_url: SEARCH,
    pipeline: 'unit',
    run_id: o.runId,
    attempt: o.attempt,
    sha: o.sha,
    branch: 'feature/x',
    default_branch: false,
    status: o.status,
    queued_at: iso(o.at),
    started_at: iso(o.at + 10 * SEC),
    finished_at: iso(o.at + 4 * MIN),
    jobs: [{ id: 'j1', name: 'test', status: o.status, started_at: iso(o.at + 10 * SEC), finished_at: iso(o.at + 4 * MIN), tests: o.tests }],
  };
}

async function intake(body: unknown): Promise<Json> {
  const res = await h.send('POST', '/intake/v1/ci/pipelines', body);
  expect(res.statusCode, res.body).toBe(202);
  return res.json() as Json;
}

const tests = (view: string) => h.api<CiTestSummary[]>('GET', `/ci/tests?repo=acme/search&view=${view}`);
const testNamed = async (name: string) => (await tests('all')).find((t) => t.name === name)!;

let search1 = '';
let search2 = '';

describe('pipelines intake and flaky tests', () => {
  it('stores runs, jobs and test results', async () => {
    const out = await intake(
      searchRun({
        runId: '900',
        attempt: 1,
        sha: S2,
        at: A1,
        status: 'failed',
        tests: [
          { suite: 'cart', name: 'adds item', file: 'test/cart.test.ts', status: 'fail', duration_ms: 120, error: 'expected 2 to equal 3' },
          { suite: 'cart', name: 'removes item', status: 'pass', duration_ms: 80 },
          { suite: 'cart', name: 'applies coupon', status: 'skip' },
          { suite: 'checkout', name: 'charges card', status: 'error', duration_ms: 2000, error: 'ECONNRESET', error_type: 'error' },
        ],
      }),
    );
    expect(out).toMatchObject({ accepted: 1, jobs: 1, tests: 4, errors: [] });
    search1 = out.runs[0];
    const d = await detail(search1);
    expect(d.run).toMatchObject({ provider: 'api', repo: 'acme/search', pipeline: 'unit', runId: 'api:900', status: 'failed', defaultBranch: false, durationMs: 4 * MIN - 10 * SEC });
    expect(d.tests).toMatchObject({ total: 4, passed: 1, failed: 2, skipped: 1, flaky: 0 });
    expect(d.tests.failures.map((f) => [f.suite, f.name, f.errorType, f.error, f.jobName, f.pipeline])).toEqual([
      ['cart', 'adds item', 'failure', 'expected 2 to equal 3', 'test', 'unit'],
      ['checkout', 'charges card', 'error', 'ECONNRESET', 'test', 'unit'],
    ]);
  });

  it('flags a test that failed and then passed on the same commit as flaky', async () => {
    const out = await intake(
      searchRun({
        runId: '900',
        attempt: 2,
        sha: S2,
        at: A2,
        status: 'failed',
        tests: [
          { suite: 'cart', name: 'adds item', status: 'pass', duration_ms: 100 },
          { suite: 'cart', name: 'removes item', status: 'pass', duration_ms: 80 },
          { suite: 'cart', name: 'applies coupon', status: 'skip' },
          { suite: 'checkout', name: 'charges card', status: 'error', duration_ms: 1800, error: 'ECONNRESET' },
        ],
      }),
    );
    search2 = out.runs[0];
    expect(search2).not.toBe(search1);

    const adds = await testNamed('adds item');
    expect(adds).toMatchObject({ runs: 2, failures: 1, flakes: 1, failureRate: 0.5, flakeRate: 0.5, lastStatus: 'passed', avgDurationMs: 110, newFlaky: true, quarantined: false });
    expect(adds.flakySince).toBe(iso(A2 + 4 * MIN));
    // Failing every time is a broken test, not a flaky one.
    expect(await testNamed('charges card')).toMatchObject({ runs: 2, failures: 2, flakes: 0, failureRate: 1, lastStatus: 'failed', flakySince: null });
    expect(await testNamed('applies coupon')).toMatchObject({ runs: 0, lastStatus: 'skipped', avgDurationMs: null });

    expect((await tests('flaky')).map((t) => t.name)).toEqual(['adds item']);
    expect((await tests('failing')).map((t) => t.name)).toEqual(['charges card']);
    expect((await tests('slowest')).map((t) => t.name)).toEqual(['charges card', 'adds item', 'removes item']);
    expect((await detail(search1)).tests).toMatchObject({ failed: 2, flaky: 1 });

    const history = await h.api<CiTestDetail>('GET', `/ci/tests/${adds.id}`);
    expect(history.history.map((r) => [r.status, r.flaky, r.runId])).toEqual([
      ['passed', true, search2],
      ['failed', true, search1],
    ]);
    const failures = await h.api<CiTestRun[]>('GET', '/ci/tests/failures?repo=acme/search');
    expect(failures).toHaveLength(3);
    expect(failures[0]).toMatchObject({ name: 'charges card', runId: search2, flaky: false });
  });

  it('does not count a failure on another commit as a flake', async () => {
    await intake(searchRun({ runId: '901', attempt: 1, sha: S3, at: A2 + 30 * MIN, status: 'failed', tests: [{ suite: 'cart', name: 'adds item', status: 'failed', duration_ms: 90 }] }));
    expect(await testNamed('adds item')).toMatchObject({ runs: 3, failures: 2, flakes: 1, lastStatus: 'failed', lastFlakeAt: iso(A2 + 4 * MIN) });
  });

  it('leaves quarantined tests out of the failing view', async () => {
    const failing = async () => (await tests('failing')).map((t) => t.name).sort();
    expect(await failing()).toEqual(['adds item', 'charges card']);
    const charges = await testNamed('charges card');
    expect(await h.api<CiTestSummary>('PATCH', `/ci/tests/${charges.id}`, { quarantined: true })).toMatchObject({ name: 'charges card', quarantined: true });
    expect(await failing()).toEqual(['adds item']);
    expect(await testNamed('charges card')).toMatchObject({ quarantined: true, lastStatus: 'failed' });
    await h.api('PATCH', `/ci/tests/${charges.id}`, { quarantined: false });
    expect(await failing()).toEqual(['adds item', 'charges card']);
  });

  it('reports partial batches and rejects invalid ones', async () => {
    const partial = await intake({
      pipelines: [
        { repository_url: SEARCH, pipeline: 'lint', run_id: 'l-1', status: 'success', finished_at: iso(A1) },
        { repository_url: SEARCH, run_id: 'l-2' },
        { repository_url: SEARCH, pipeline: 'lint', run_id: 'l-3', status: 'exploded' },
      ],
    });
    expect(partial).toMatchObject({ accepted: 1, errors: ['pipelines[1]: "pipeline" is required', 'pipelines[2]: unknown status "exploded"'] });
    const none = await h.send('POST', '/intake/v1/ci/pipelines', { pipeline: 'x', run_id: '1' });
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toBe('"repository_url" is required');
    expect((await h.send('POST', '/intake/v1/ci/pipelines', { pipelines: [] }, { key: null })).statusCode).toBe(401);
  });

  it('settles a run whose completion event never came once its jobs are done', async () => {
    await intake({
      repository_url: 'https://gitlab.example.com/acme/worker.git',
      pipeline: 'nightly',
      run_id: 'n-1',
      branch: 'main',
      default_branch: true,
      status: 'running',
      queued_at: iso(T0 + HOUR),
      started_at: iso(T0 + HOUR + MIN),
      jobs: [
        { id: 'a', name: 'lint', status: 'failed', allow_failure: true, started_at: iso(T0 + HOUR + MIN), finished_at: iso(T0 + HOUR + 2 * MIN) },
        { id: 'b', name: 'build', status: 'success', started_at: iso(T0 + HOUR + 2 * MIN), finished_at: iso(T0 + HOUR + 6 * MIN) },
      ],
    });
    const id = (await runsOf('acme/worker')).runs[0]!.id;
    await finalizeCiRuns(ctx(), Date.now());
    expect((await detail(id)).run.status).toBe('running');
    // Ten quiet minutes later every job is finished: the run settles (an allowed failure does not fail it).
    await finalizeCiRuns(ctx(), Date.now() + 11 * MIN);
    const d = await detail(id);
    expect(d.run).toMatchObject({ status: 'success', finishedAt: iso(T0 + HOUR + 6 * MIN), durationMs: 5 * MIN, queueMs: MIN, failedJobs: 0 });
    expect(d.traced).toBe(true);
    const [lint] = await ctx().db.select().from(spans).where(and(eq(spans.traceId, ciTraceId(id)), eq(spans.resource, 'lint')));
    expect(lint).toMatchObject({ status: 'unset' });
    expect(lint!.attributes).toMatchObject({ 'ci.job.allow_failure': true, 'cicd.pipeline.task.run.result': 'failure' });
  });
});

// ---------------------------------------------------------------- JUnit

const REPORT = `<?xml version="1.0" encoding="UTF-8"?>
<!-- written by a test runner -->
<testsuites name="all" tests="7" failures="1" errors="1">
  <testsuite name="payments" file="tests/test_payments.py">
    <testsuite name="payments.refunds">
      <testcase classname="payments.refunds.RefundTest" name="test_full_refund" time="0.25"/>
      <testcase name="test_partial &amp; split" time="0.5">
        <failure message="assert 3 &lt; 2" type="AssertionError"><![CDATA[Traceback:
  x < y && z]]></failure>
      </testcase>
    </testsuite>
    <testcase classname="payments.CardTest" name="test_declined" time="1.5">
      <error message="timeout" type="TimeoutError">connection timed out after 1.5s</error>
    </testcase>
    <testcase classname="payments.CardTest" name="test_3ds" time="0"><skipped message="needs sandbox"/></testcase>
    <testcase classname="payments.CardTest" name="test_retry" time="0.75">
      <flakyFailure message="first attempt failed" type="AssertionError"/>
    </testcase>
  </testsuite>
  <ns2:testsuite xmlns:ns2="urn:example" name="ns"><ns2:testcase classname="NsTest" name="namespaced"/></ns2:testsuite>
</testsuites>`;

describe('JUnit XML', () => {
  it('reads nested suites, failures vs errors, skips, CDATA, entities and re-runs', () => {
    const r = parseJunit(REPORT);
    expect(r.suites).toBe(3);
    expect(r.truncated).toBe(false);
    expect(r.tests.map((t) => [t.suite, t.name, t.status, t.errorType, t.durationMs])).toEqual([
      ['payments.refunds.RefundTest', 'test_full_refund', 'passed', null, 250],
      ['payments.refunds', 'test_partial & split', 'failed', 'failure', 500],
      ['payments.CardTest', 'test_declined', 'failed', 'error', 1500],
      ['payments.CardTest', 'test_3ds', 'skipped', null, 0],
      ['payments.CardTest', 'test_retry', 'failed', 'failure', 750],
      ['payments.CardTest', 'test_retry', 'passed', null, 750],
      ['NsTest', 'namespaced', 'passed', null, null],
    ]);
    expect(r.tests[1]!.error).toBe('AssertionError\nassert 3 < 2\nTraceback:\n  x < y && z');
    expect(r.tests[2]!.error).toBe('TimeoutError\ntimeout\nconnection timed out after 1.5s');
    expect(r.tests[0]!.file).toBe('tests/test_payments.py');
    expect(junitTimeMs('1,234.5')).toBe(1_234_500);
    expect(junitTimeMs('-1')).toBeNull();
  });

  it('refuses DTDs, entity expansion, deep nesting and malformed markup', () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]><testsuite><testcase name="&lol2;"/></testsuite>`;
    const xxe = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><testsuite><testcase name="&xxe;"/></testsuite>`;
    for (const xml of [bomb, xxe]) expect(() => parseJunit(xml)).toThrow(/Document type declarations are not allowed/);
    expect(() => parseJunit(`${'<testsuite>'.repeat(100)}${'</testsuite>'.repeat(100)}`)).toThrow(/nested too deeply/);
    expect(() => parseJunit('<testsuite><testcase name="x"')).toThrow(XmlError);
    expect(() => parseJunit('<testsuite><testcase name=x/></testsuite>')).toThrow(/Unquoted attribute/);
    expect(() => parseJunit('<testsuite><![CDATA[never closed</testsuite>')).toThrow(/Unterminated CDATA/);
    // Undeclared entities and out-of-range references stay literal text.
    expect(parseJunit('<testsuite><testcase name="a &xxe; b &#x110000;"/></testsuite>').tests[0]!.name).toBe('a &xxe; b &#x110000;');
    const many = `<testsuite>${Array.from({ length: 5 }, (_, i) => `<testcase name="t${i}"/>`).join('')}</testsuite>`;
    expect(parseJunit(many, 3)).toMatchObject({ truncated: true, tests: [{ name: 't0' }, { name: 't1' }, { name: 't2' }] });
    const long = parseJunit(`<testsuite><testcase name="big"><failure>${'x'.repeat(100_000)}</failure></testcase></testsuite>`);
    expect(long.tests[0]!.error!.length).toBeLessThanOrEqual(4000);
  });

  const upload = (qs: string, body: string | Buffer, headers: Record<string, string> = {}, key?: string | null) =>
    h.send('POST', `/intake/v1/ci/junit?${qs}`, body, { headers: { 'content-type': 'application/xml', ...headers }, key });

  it('attaches uploads to the run they came from', async () => {
    const byRun = await upload(`repository_url=${encodeURIComponent(SEARCH)}&run_id=900&job=test`, REPORT);
    expect(byRun.statusCode, byRun.body).toBe(202);
    // The newest attempt of the run, and its job.
    expect(byRun.json()).toMatchObject({ accepted: 7, suites: 3, truncated: false, attachedToRun: search2 });
    const d = await detail(search2);
    expect(d.tests.failures.map((f) => f.name)).toEqual(expect.arrayContaining(['test_partial & split', 'test_declined', 'test_retry']));
    expect(d.tests.failures.find((f) => f.name === 'test_declined')).toMatchObject({ jobName: 'test', errorType: 'error' });
    // A report uploaded after its job finished is timed at the job's finish.
    const uploaded = await ctx().db.select({ ts: ciTestRuns.ts }).from(ciTestRuns).innerJoin(ciTests, eq(ciTests.id, ciTestRuns.testId)).where(eq(ciTests.name, 'test_declined'));
    expect(uploaded.map((r) => r.ts.toISOString())).toEqual([iso(A2 + 4 * MIN)]);

    const bySha = await upload(`repository_url=git%40github.com%3Aacme%2Fsearch.git&sha=${S3}`, zlib.gzipSync(REPORT), { 'content-encoding': 'gzip' });
    expect(bySha.statusCode, bySha.body).toBe(202);
    expect(bySha.json().attachedToRun).not.toBe(search2);
    expect(bySha.json().attachedToRun).toBe((await runsOf('acme/search')).runs.find((r) => r.runId === 'api:901')!.id);

    const loose = await upload(`repository_url=${encodeURIComponent(SEARCH)}`, REPORT);
    expect(loose.json()).toMatchObject({ accepted: 7, attachedToRun: null });
  });

  it('rejects hostile or empty reports and bad parameters', async () => {
    const repo = `repository_url=${encodeURIComponent(SEARCH)}`;
    const dtd = await upload(repo, `<!DOCTYPE x [<!ENTITY a "b">]><testsuite><testcase name="&a;"/></testsuite>`);
    expect(dtd.statusCode).toBe(400);
    expect(dtd.json().error).toBe('Invalid JUnit XML: Document type declarations are not allowed');
    const empty = await upload(repo, '<testsuites/>');
    expect([empty.statusCode, empty.json().error]).toEqual([400, 'No test cases found in the report']);
    expect((await upload('', REPORT)).statusCode).toBe(400);
    expect((await upload(`${repo}&sha=not-a-sha`, REPORT)).statusCode).toBe(400);
    expect((await upload(repo, REPORT, {}, null)).statusCode).toBe(401);
    const stored = await ctx().db.select({ n: sql<number>`count(*)::int` }).from(ciTests).where(eq(ciTests.name, 'a'));
    expect(stored[0]!.n).toBe(0);
  });
});

// ---------------------------------------------------------------- summaries

describe('pipeline summaries', () => {
  it('summarizes pipelines with success rate, durations and recent runs', async () => {
    const { pipelines, facets } = await h.api<CiPipelineList>('GET', '/ci/pipelines?repo=acme/checkout');
    expect(pipelines).toHaveLength(1);
    expect(pipelines[0]).toMatchObject({
      key: 'github|acme/checkout|CI',
      runs: 2,
      successRate: 0.5,
      failures: 1,
      defaultBranch: 'main',
      p50DurationMs: (9 * MIN + 10 * SEC + 6 * MIN) / 2,
      recent: ['failed', 'success'],
    });
    expect(pipelines[0]!.lastRun.id).toBe(attempt2);
    expect(pipelines[0]!.durations).toEqual([
      [T0, 9 * MIN + 10 * SEC],
      [T0 + 30 * MIN, 6 * MIN],
    ]);
    expect(facets.providers).toEqual(['api', 'github']);
    expect(facets.repos).toEqual(['acme/checkout', 'acme/search', 'acme/worker']);
    expect(facets.branches).toEqual(expect.arrayContaining(['main', 'feature/x']));

    const all = await h.api<CiPipelineList>('GET', '/ci/pipelines');
    // Default-branch pipelines first.
    expect(all.pipelines.map((p) => p.pipeline).slice(0, 2).sort()).toEqual(['CI', 'nightly']);
  });

  it('filters runs and ranks slow jobs', async () => {
    expect((await h.api<CiRunList>('GET', '/ci/runs?repo=acme/checkout&status=failed')).total).toBe(1);
    expect((await h.api<CiRunList>('GET', '/ci/runs?q=cart%20totals')).total).toBe(2);
    expect((await h.api<CiRunList>('GET', '/ci/runs?defaultBranch=false&pipeline=unit')).total).toBe(3);
    const page = await h.api<CiRunList>('GET', '/ci/runs?repo=acme/search&limit=1&offset=1');
    expect([page.runs.length, page.total]).toEqual([1, 4]);

    const slow = await h.api<CiSlowJob[]>('GET', '/ci/slow-jobs?repo=acme/checkout');
    expect(slow.map((j) => j.name)).toEqual(['test', 'build']);
    expect(slow[0]).toMatchObject({ runs: 2, failures: 1, p50Ms: 5 * MIN, p95Ms: 5 * MIN, avgQueueMs: 25 * SEC, lastRunId: attempt2 });
  });
});

// ---------------------------------------------------------------- retention

describe('retention', () => {
  it('keeps the newest runs per repository and drops everything past the retention period', async () => {
    const before = await ciSettings(ctx());
    try {
      await saveCiSettings(ctx(), { maxRunsPerRepo: 1 });
      await purgeCi(ctx(), NOW);
      const left = await ctx().db.select({ repo: ciPipelineRuns.repo, id: ciPipelineRuns.id }).from(ciPipelineRuns);
      expect(left.filter((r) => r.repo === 'acme/checkout').map((r) => r.id)).toEqual([attempt2]);
      expect(left.filter((r) => r.repo === 'acme/search')).toHaveLength(1);
      // Test results of deleted runs go with them; unattached uploads stay.
      const orphans = await ctx().db.select({ n: sql<number>`count(*)::int` }).from(ciTestRuns).where(inArray(ciTestRuns.pipelineRunId, [search1, search2]));
      expect(orphans[0]!.n).toBe(0);
      const unattached = await ctx().db.select({ n: sql<number>`count(*)::int` }).from(ciTestRuns).where(sql`${ciTestRuns.pipelineRunId} is null`);
      expect(unattached[0]!.n).toBe(7);

      await saveCiSettings(ctx(), { maxRunsPerRepo: before.maxRunsPerRepo });
      await purgeCi(ctx(), NOW + (before.retentionDays + 1) * 24 * HOUR);
      for (const table of [ciPipelineRuns, ciTestRuns, ciTests]) {
        const [row] = await ctx().db.select({ n: sql<number>`count(*)::int` }).from(table);
        expect(row!.n).toBe(0);
      }
    } finally {
      await saveCiSettings(ctx(), before);
    }
  });
});
