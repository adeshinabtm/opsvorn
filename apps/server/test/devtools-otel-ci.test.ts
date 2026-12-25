// Pipeline runs read from OpenTelemetry CI/CD spans: a semantic-convention trace (GitHub receiver
// style) and a Jenkins OpenTelemetry plugin trace become runs with jobs and steps, roots exported
// after their children are picked up later, app services, Opsvorn's own ci:<repo> traces and runs
// without a repository are left alone, and finished runs link the source trace instead of writing one.
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ciJobs, ciPipelineRuns, spans } from '../src/db/schema';
import type { CiRunDetail } from '../src/shared/devtools';
import { ciTraceId, finalizeCiRuns } from '../src/telemetry/devtools/ci';
import { scanOtelCi } from '../src/telemetry/devtools/otel-ci';
import { shaOf } from './devtools-helpers';
import { bootIntake, type Harness } from './intake-helpers';
import { otlpTraces, spanId, traceId, type SpanSpec } from './llm-helpers';

const SEC = 1000;
const MIN = 60_000;
/** Start of the runs: twenty minutes ago, on the second. */
const T0 = Math.floor((Date.now() - 20 * MIN) / SEC) * SEC;

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
}, 120_000);

afterAll(async () => {
  await h?.close();
});

const ctx = () => h.opsvorn.ctx;
const scan = () => scanOtelCi(ctx(), { lagMs: 0 });

async function post(service: string, list: SpanSpec[], resource: Record<string, unknown> = {}) {
  const res = await h.send('POST', '/v1/traces', JSON.stringify(otlpTraces(service, list, resource, 'cicd')), { headers: { 'content-type': 'application/json' } });
  expect(res.statusCode).toBe(200);
}

async function otelRuns() {
  return ctx().db.select().from(ciPipelineRuns).where(eq(ciPipelineRuns.provider, 'otel'));
}

async function runOf(trace: string) {
  const [run] = await ctx().db.select().from(ciPipelineRuns).where(and(eq(ciPipelineRuns.provider, 'otel'), eq(ciPipelineRuns.traceId, trace)));
  expect(run).toBeDefined();
  const jobs = await ctx().db.select().from(ciJobs).where(eq(ciJobs.pipelineRunId, run!.id)).orderBy(ciJobs.startedAt);
  return { run: run!, jobs };
}

// ---------------------------------------------------------------- traces

/** A GitHub Actions run as the Collector's GitHub receiver exports it (OTel CI/CD semantic conventions). */
const GH = { trace: traceId(), root: spanId(), build: spanId(), test: spanId(), steps: [spanId(), spanId(), spanId(), spanId()] };
const WEB_SHA = shaOf('web:ci');

const githubTrace = (): SpanSpec[] => [
  {
    traceId: GH.trace,
    spanId: GH.root,
    name: 'CI',
    start: T0,
    durationMs: 6 * MIN,
    error: 'failure',
    attributes: {
      'cicd.pipeline.name': 'CI',
      'cicd.pipeline.run.id': '9001',
      'cicd.pipeline.result': 'failure',
      'cicd.pipeline.run.url.full': 'https://github.com/acme/web/actions/runs/9001',
      'vcs.ref.head.name': 'refs/heads/feature/cart',
      'vcs.ref.head.revision': WEB_SHA,
      'vcs.change.id': '42',
    },
  },
  {
    traceId: GH.trace,
    spanId: GH.build,
    parentSpanId: GH.root,
    name: 'build',
    start: T0 + 5 * SEC,
    durationMs: 2 * MIN,
    attributes: {
      'cicd.pipeline.name': 'CI',
      'cicd.pipeline.task.name': 'build',
      'cicd.pipeline.task.run.result': 'success',
      'cicd.pipeline.task.run.url.full': 'https://github.com/acme/web/actions/runs/9001/job/1',
      'cicd.worker.name': 'ubuntu-24.04 #3',
    },
  },
  { traceId: GH.trace, spanId: GH.steps[0]!, parentSpanId: GH.build, name: 'Checkout', start: T0 + 6 * SEC, durationMs: 4 * SEC },
  { traceId: GH.trace, spanId: GH.steps[1]!, parentSpanId: GH.build, name: 'Compile', start: T0 + 11 * SEC, durationMs: 90 * SEC },
  {
    traceId: GH.trace,
    spanId: GH.test,
    parentSpanId: GH.root,
    name: 'test',
    start: T0 + 150 * SEC,
    durationMs: 3 * MIN,
    error: 'Process completed with exit code 1',
    attributes: { 'cicd.pipeline.name': 'CI', 'cicd.pipeline.task.name': 'test', 'cicd.pipeline.task.run.result': 'failure' },
  },
  { traceId: GH.trace, spanId: GH.steps[2]!, parentSpanId: GH.test, name: 'Run tests', start: T0 + 151 * SEC, durationMs: 150 * SEC, error: true },
  {
    traceId: GH.trace,
    spanId: GH.steps[3]!,
    parentSpanId: GH.test,
    name: 'Upload report',
    start: T0 + 302 * SEC,
    durationMs: 0,
    attributes: { 'cicd.pipeline.task.run.result': 'skip' },
  },
];

/**
 * A multibranch Jenkins build as the Jenkins OpenTelemetry plugin exports it (legacy and semantic-convention
 * attributes both on): no git attributes on the root, the repository on the checkout step, stages inside an
 * agent span that is a task span too, and a downstream build in the same trace.
 */
const JK = {
  trace: traceId(),
  root: spanId(),
  start: spanId(),
  run: spanId(),
  alloc: spanId(),
  agent: spanId(),
  scm: spanId(),
  checkout: spanId(),
  build: spanId(),
  buildSh: spanId(),
  test: spanId(),
  testSh: spanId(),
  trigger: spanId(),
  downstream: spanId(),
  downstreamStep: spanId(),
  fin: spanId(),
};

const jenkinsTrace = (): SpanSpec[] => {
  let n = 0;
  const step = (type: string, name: string, result?: string) => ({
    'jenkins.pipeline.step.id': String(++n),
    'jenkins.pipeline.step.type': type,
    'jenkins.pipeline.step.name': name,
    'cicd.pipeline.task.run.id': String(n),
    'cicd.pipeline.task.type': type,
    'cicd.pipeline.task.name': name,
    ...(result ? { 'jenkins.pipeline.step.result': result } : {}),
  });
  const T = JK.trace;
  return [
    {
      traceId: T,
      spanId: JK.root,
      name: 'BUILD acme/api/main',
      kind: 2,
      start: T0,
      durationMs: 4 * MIN,
      error: 'UNSTABLE',
      attributes: {
        'ci.pipeline.id': 'acme/api/main',
        'ci.pipeline.name': 'acme » api » main',
        'ci.pipeline.type': 'workflow',
        'ci.pipeline.multibranch.type': 'branch',
        'ci.pipeline.run.number': 17,
        'ci.pipeline.run.result': 'UNSTABLE',
        'ci.pipeline.run.url': 'https://jenkins.example.com/job/acme/job/api/job/main/17/',
        'ci.pipeline.run.cause': ['UserIdCause:alice'],
        'ci.pipeline.run.committers': ['bob'],
        'cicd.pipeline.name': 'acme/api/main',
        'cicd.pipeline.run.id': 'acme/api/main/17',
        'cicd.pipeline.run.url.full': 'https://jenkins.example.com/job/acme/job/api/job/main/17/',
        'cicd.pipeline.result': 'failure',
      },
    },
    { traceId: T, spanId: JK.start, parentSpanId: JK.root, name: 'Phase: Start', start: T0, durationMs: 1 * SEC },
    { traceId: T, spanId: JK.run, parentSpanId: JK.root, name: 'Phase: Run', start: T0 + 1 * SEC, durationMs: 230 * SEC },
    { traceId: T, spanId: JK.alloc, parentSpanId: JK.run, name: 'Agent Allocation', start: T0 + 1 * SEC, durationMs: 1 * SEC, attributes: step('node', 'agent.allocate') },
    {
      traceId: T,
      spanId: JK.agent,
      parentSpanId: JK.run,
      name: 'Agent',
      start: T0 + 2 * SEC,
      durationMs: 225 * SEC,
      attributes: { ...step('node', 'agent'), 'jenkins.pipeline.step.agent.label': 'linux' },
    },
    { traceId: T, spanId: JK.scm, parentSpanId: JK.agent, name: 'Stage: Declarative: Checkout SCM', start: T0 + 2 * SEC, durationMs: 5 * SEC, attributes: step('stage', 'Declarative: Checkout SCM', 'SUCCESS') },
    {
      traceId: T,
      spanId: JK.checkout,
      parentSpanId: JK.scm,
      name: 'checkout: github.com/acme/api',
      kind: 3,
      start: T0 + 2 * SEC,
      durationMs: 4 * SEC,
      attributes: {
        ...step('checkout', 'General SCM'),
        'rpc.system': 'ssh',
        'rpc.service': 'git',
        'server.address': 'github.com',
        'git.repository': 'acme/api',
        'git.branch': 'main',
        'ci.pipeline.run.user': 'SYSTEM',
      },
    },
    { traceId: T, spanId: JK.build, parentSpanId: JK.agent, name: 'Stage: Build', start: T0 + 8 * SEC, durationMs: 60 * SEC, attributes: step('stage', 'Build', 'SUCCESS') },
    { traceId: T, spanId: JK.buildSh, parentSpanId: JK.build, name: 'Shell Script', start: T0 + 9 * SEC, durationMs: 55 * SEC, attributes: step('sh', 'Shell Script', 'SUCCESS') },
    {
      traceId: T,
      spanId: JK.test,
      parentSpanId: JK.agent,
      name: 'Stage: Test',
      start: T0 + 70 * SEC,
      durationMs: 150 * SEC,
      error: 'script returned exit code 1',
      attributes: step('stage', 'Test', 'UNSTABLE'),
    },
    { traceId: T, spanId: JK.testSh, parentSpanId: JK.test, name: 'Shell Script', start: T0 + 71 * SEC, durationMs: 140 * SEC, error: true, attributes: step('sh', 'Shell Script', 'FAILURE') },
    { traceId: T, spanId: JK.trigger, parentSpanId: JK.test, name: 'Build a job', start: T0 + 212 * SEC, durationMs: 5 * SEC, attributes: step('build', 'Build a job', 'SUCCESS') },
    // The downstream build the test stage triggered: a run of its own (no repository: skipped).
    {
      traceId: T,
      spanId: JK.downstream,
      parentSpanId: JK.trigger,
      name: 'BUILD acme/notify',
      kind: 2,
      start: T0 + 213 * SEC,
      durationMs: 3 * SEC,
      attributes: { 'ci.pipeline.id': 'acme/notify', 'ci.pipeline.run.number': 5, 'cicd.pipeline.name': 'acme/notify', 'cicd.pipeline.run.id': 'acme/notify/5' },
    },
    { traceId: T, spanId: JK.downstreamStep, parentSpanId: JK.downstream, name: 'Shell Script', start: T0 + 214 * SEC, durationMs: 1 * SEC, attributes: step('sh', 'Shell Script', 'SUCCESS') },
    { traceId: T, spanId: JK.fin, parentSpanId: JK.root, name: 'Phase: Finalise', start: T0 + 232 * SEC, durationMs: 2 * SEC },
  ];
};

/** A tag build of a GitLab project whose root span is exported after its jobs. */
const LATE = { trace: traceId(), root: spanId(), job: spanId(), step: spanId() };

const lateChildren = (): SpanSpec[] => [
  {
    traceId: LATE.trace,
    spanId: LATE.job,
    parentSpanId: LATE.root,
    name: 'package',
    start: T0 + 10 * SEC,
    durationMs: 50 * SEC,
    attributes: { 'cicd.pipeline.task.name': 'package', 'cicd.pipeline.task.type': 'build', 'cicd.pipeline.task.run.result': 'success' },
  },
  { traceId: LATE.trace, spanId: LATE.step, parentSpanId: LATE.job, name: 'docker build', start: T0 + 11 * SEC, durationMs: 45 * SEC },
];

const lateRoot = (): SpanSpec[] => [
  {
    traceId: LATE.trace,
    spanId: LATE.root,
    name: 'release',
    start: T0,
    durationMs: 70 * SEC,
    attributes: {
      'cicd.pipeline.name': 'release',
      'cicd.pipeline.run.id': '555',
      'cicd.pipeline.result': 'success',
      'vcs.ref.head.name': 'v2.0.0',
      'vcs.ref.head.type': 'tag',
    },
  },
];

// ---------------------------------------------------------------- tests

describe('OpenTelemetry CI/CD spans', () => {
  it('reads semantic-convention and Jenkins plugin traces as pipeline runs, and nothing else', async () => {
    await post('acme-web', githubTrace(), { 'vcs.repository.url.full': 'https://github.com/acme/web', 'vcs.provider.name': 'github' });
    await post('jenkins', jenkinsTrace(), { 'service.version': '2.452' });
    // An application, Opsvorn's own derived CI traces, and a pipeline without any repository.
    const app = traceId();
    const appRoot = spanId();
    await post('shop-web', [
      { traceId: app, spanId: appRoot, name: 'GET /cart', kind: 2, start: T0, durationMs: 120, attributes: { 'http.request.method': 'GET', 'http.route': '/cart' } },
      { traceId: app, spanId: spanId(), parentSpanId: appRoot, name: 'SELECT carts', kind: 3, start: T0 + 5, durationMs: 40, attributes: { 'db.system': 'postgresql' } },
    ]);
    const derived = traceId();
    await post('ci:acme/web', [
      { traceId: derived, spanId: spanId(), name: 'CI', start: T0, durationMs: MIN, attributes: { 'cicd.pipeline.name': 'CI', 'cicd.pipeline.run.id': '1', 'vcs.repository.url.full': 'https://github.com/acme/web' } },
    ]);
    await post('nightly-builder', [
      { traceId: traceId(), spanId: spanId(), name: 'nightly', start: T0, durationMs: MIN, attributes: { 'cicd.pipeline.name': 'nightly', 'cicd.pipeline.run.url.full': 'https://ci.example.com/runs/5' } },
    ]);

    // The Jenkins downstream build and the nightly pipeline have no repository.
    expect(await scan()).toEqual({ services: 3, runs: 2, skipped: 2 });

    const gh = await runOf(GH.trace);
    expect(gh.run).toMatchObject({
      repo: 'acme/web',
      pipeline: 'CI',
      runId: '9001',
      attempt: 1,
      branch: 'feature/cart',
      tag: null,
      sha: WEB_SHA,
      defaultBranch: false,
      status: 'failed',
      prNumber: 42,
      url: 'https://github.com/acme/web/actions/runs/9001',
      durationMs: 6 * MIN,
    });
    expect(gh.run.startedAt?.getTime()).toBe(T0);
    expect(gh.jobs.map((j) => [j.externalId, j.name, j.status])).toEqual([
      [GH.build, 'build', 'success'],
      [GH.test, 'test', 'failed'],
    ]);
    expect(gh.jobs[0]).toMatchObject({ runner: 'ubuntu-24.04 #3', url: 'https://github.com/acme/web/actions/runs/9001/job/1', durationMs: 2 * MIN, failureReason: null });
    expect(gh.jobs[0]!.steps.map((s) => [s.number, s.name, s.status])).toEqual([
      [1, 'Checkout', 'success'],
      [2, 'Compile', 'success'],
    ]);
    expect(gh.jobs[1]!.failureReason).toBe('Process completed with exit code 1');
    expect(gh.jobs[1]!.steps.map((s) => [s.name, s.status])).toEqual([
      ['Run tests', 'failed'],
      ['Upload report', 'skipped'],
    ]);

    const jk = await runOf(JK.trace);
    // The repository comes from the checkout step; the multibranch job name holds the branch.
    expect(jk.run).toMatchObject({
      repo: 'acme/api',
      repoUrl: 'https://github.com/acme/api',
      pipeline: 'acme/api',
      runId: 'acme/api/main/17',
      number: 17,
      branch: 'main',
      defaultBranch: true,
      sha: null,
      status: 'failed',
      trigger: 'manual',
      url: 'https://jenkins.example.com/job/acme/job/api/job/main/17/',
      author: 'alice',
    });
    // Stages are the jobs (through the phase and agent wrappers); their leaf steps are the steps,
    // without the downstream build's.
    expect(jk.jobs.map((j) => [j.externalId, j.name, j.status, j.runner])).toEqual([
      [JK.scm, 'Declarative: Checkout SCM', 'success', 'linux'],
      [JK.build, 'Build', 'success', 'linux'],
      [JK.test, 'Test', 'failed', 'linux'],
    ]);
    expect(jk.jobs[2]!.failureReason).toBe('script returned exit code 1');
    expect(jk.jobs.map((j) => j.steps.map((s) => [s.name, s.status]))).toEqual([
      [['General SCM', 'success']],
      [['Shell Script', 'success']],
      [
        ['Shell Script', 'failed'],
        ['Build a job', 'success'],
      ],
    ]);

    const all = await otelRuns();
    expect(all.map((r) => r.traceId).sort()).toEqual([GH.trace, JK.trace].sort());
    expect(all.some((r) => r.traceId === derived)).toBe(false);
  });

  it('reads nothing twice', async () => {
    expect(await scan()).toEqual({ services: 3, runs: 0, skipped: 0 });
    expect(await otelRuns()).toHaveLength(2);
  });

  it('picks up a run whose root span is exported after its jobs', async () => {
    const resource = { 'vcs.owner.name': 'acme', 'vcs.repository.name': 'mobile', 'vcs.provider.name': 'gitlab' };
    await post('acme-mobile', lateChildren(), resource);
    expect(await scan()).toEqual({ services: 4, runs: 0, skipped: 0 });

    await post('acme-mobile', lateRoot(), resource);
    expect(await scan()).toEqual({ services: 4, runs: 1, skipped: 0 });
    const late = await runOf(LATE.trace);
    expect(late.run).toMatchObject({ repo: 'acme/mobile', repoUrl: 'https://gitlab.com/acme/mobile', pipeline: 'release', runId: '555', tag: 'v2.0.0', branch: null, status: 'success' });
    expect(late.jobs.map((j) => [j.externalId, j.name, j.status, j.steps.map((s) => s.name)])).toEqual([[LATE.job, 'package', 'success', ['docker build']]]);
  });

  it('links finished runs to their source trace instead of writing a derived one', async () => {
    const { run } = await runOf(GH.trace);
    const before = await h.api<CiRunDetail>('GET', `/ci/runs/${run.id}`);
    expect(before).toMatchObject({ traced: false, run: { provider: 'otel', traceId: null } });

    await finalizeCiRuns(ctx(), Date.now() + 10 * MIN);
    const d = await h.api<CiRunDetail>('GET', `/ci/runs/${run.id}`);
    expect(d.traced).toBe(true);
    expect(d.run.traceId).toBe(GH.trace);
    expect(d.jobs.map((j) => j.spanId)).toEqual([GH.build, GH.test]);

    const ids = (await otelRuns()).map((r) => ciTraceId(r.id));
    const [derived] = await ctx().db.select({ n: sql<number>`count(*)::int` }).from(spans).where(sql`${spans.traceId} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`);
    expect(Number(derived!.n)).toBe(0);
    const finalized = await otelRuns();
    expect(finalized.every((r) => r.metricsEmitted && r.traceWrittenAt !== null)).toBe(true);
    expect(finalized.map((r) => r.traceId).sort()).toEqual([GH.trace, JK.trace, LATE.trace].sort());
  });
});
