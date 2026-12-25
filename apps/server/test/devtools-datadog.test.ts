// Datadog-compatible intake: CI Visibility pipeline events (POST /api/v2/ci/pipeline) become CI runs,
// even when job and step events arrive before their pipeline; DORA deployments and failures
// (POST /api/v2/dora/*) become deployments and incident-attributed change failures. Requests carry
// an Opsvorn ingest key as DD-API-KEY and get Datadog's JSON:API answers.
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeEvents, serviceDefinitions } from '../src/db/schema';
import type { CiRunDetail, Deployment, DeploymentList } from '../src/shared/devtools';
import { parseCiPipelineEvents, parseDoraDeployment, parseDoraFailure } from '../src/telemetry/devtools/datadog';
import { DAY, HOUR, iso, shaOf } from './devtools-helpers';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const NOW = Date.now();
const T = Math.floor((NOW - 2 * DAY) / HOUR) * HOUR;
/** Unix nanoseconds, as datadog-ci sends them. */
const ns = (ms: number) => ms * 1_000_000;

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
}, 120_000);

afterAll(async () => {
  await h?.close();
});

/** Authenticates like datadog-ci: the ingest key in DD-API-KEY. */
const dd = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  h.send('POST', path, body, { key: null, headers: { 'dd-api-key': h.key, ...headers } });

const deploymentsOf = async (service: string) => (await h.api<DeploymentList>('GET', `/devtools/deployments?service=${service}`)).deployments;

function doraDeployment(attrs: Json): Json {
  return { data: { attributes: { env: 'production', ...attrs } } };
}

describe('Datadog payload mapping', () => {
  const pipeline = (resource: Json) => ({ data: { attributes: { provider_name: 'custom', resource } } });

  it('maps a pipeline event, stripping refs and never storing e-mail addresses', () => {
    const batch = parseCiPipelineEvents(
      pipeline({
        level: 'pipeline',
        unique_id: 'p-1',
        name: 'Deploy',
        url: 'https://ci.example.com/p/1',
        start: iso(T),
        end: iso(T + 10 * MIN),
        status: 'error',
        partial_retry: false,
        pipeline_id: '#023',
        queue_time: 30_000,
        is_manual: true,
        git: {
          repository_url: 'git@github.com:acme/checkout.git',
          sha: shaOf('one').toUpperCase(),
          branch: 'refs/heads/main',
          default_branch: 'main',
          author_email: 'dana@example.com',
          author_name: 'Dana Dev',
          committer_email: 'ci@example.com',
          message: 'Fix totals\n\nLonger body',
        },
      }),
    );
    expect(batch.errors).toEqual([]);
    const [{ uid, record }] = batch.pipelines as [(typeof batch.pipelines)[number]];
    expect(uid).toBe('p-1');
    expect(record).toMatchObject({
      runId: 'dd:p-1',
      pipeline: 'Deploy',
      number: 23,
      branch: 'main',
      tag: null,
      sha: shaOf('one'),
      status: 'failed',
      trigger: 'manual',
      defaultBranch: true,
      author: 'Dana Dev',
      commitMessage: 'Fix totals',
      queuedAt: T - 30_000,
      startedAt: T,
      finishedAt: T + 10 * MIN,
    });
    expect(JSON.stringify(batch)).not.toContain('@example.com');

    const tagged = parseCiPipelineEvents(
      pipeline({ level: 'pipeline', unique_id: 'p-2', name: 'Release', start: iso(T), status: 'running', git: { repository_url: 'https://gitlab.com/acme/app', branch: 'refs/tags/v1.2.0' } }),
    );
    expect(tagged.pipelines[0]!.record).toMatchObject({ branch: null, tag: 'v1.2.0', status: 'running', finishedAt: null });
  });

  it('reports invalid events and keeps the valid ones', () => {
    const batch = parseCiPipelineEvents({
      data: [
        { attributes: { resource: { level: 'workflow', name: 'x' } } },
        { attributes: { resource: { level: 'job', id: 'j1', name: 'unit', pipeline_unique_id: 'p', pipeline_name: 'CI', start: iso(T), status: 'success' } } },
        { attributes: { resource: { level: 'pipeline', unique_id: 'p', name: 'CI', start: iso(T), end: iso(T + MIN), status: 'success' } } },
        { attributes: { resource: { level: 'step', name: 'lint', pipeline_unique_id: 'p', pipeline_name: 'CI', start: iso(T), end: iso(T + 1), status: 'success' } } },
        { attributes: { resource: { level: 'stage', id: 's', name: 'build', pipeline_unique_id: 'p', pipeline_name: 'CI', start: iso(T), end: iso(T + 1), status: 'success' } } },
        { attributes: { resource: { level: 'job', id: 'j2', name: 'e2e', pipeline_unique_id: 'p', pipeline_name: 'CI', start: iso(T), end: iso(T + MIN), status: 'flaky' } } },
      ],
    });
    expect(batch.errors).toEqual([
      'data[0].attributes.resource.level must be pipeline, stage, job or step',
      'data[1].attributes.resource.end is required for a finished job',
      'data[2].attributes.resource.git.repository_url is required: Opsvorn groups pipeline runs by repository',
      'data[3].attributes.resource.job_id or job_name is required (Opsvorn shows steps inside their job)',
      'data[5].attributes.resource.status "flaky" is not one of success, error, canceled, skipped, blocked, running',
    ]);
    expect(batch.stages).toBe(1);
    expect(parseCiPipelineEvents({ level: 'pipeline' }).errors).toEqual(['Expected a JSON:API body: {"data": {"attributes": {...}}}']);
  });

  it('maps DORA deployments and failures', () => {
    const dep = parseDoraDeployment({
      data: { attributes: { service: 'shop', id: 'd1', team: 'web', version: '1.4.0', started_at: ns(T), finished_at: ns(T + 5 * MIN), custom_tags: ['region:eu', 'region:eu'], git: { commit_sha: 'ABC1234', repository_url: 'github.com/acme/shop' } } },
    });
    expect(dep.errors).toEqual([]);
    expect(dep.items[0]).toMatchObject({ externalId: 'dd:d1', service: 'shop', version: '1.4.0', sha: 'abc1234', startedAt: T, finishedAt: T + 5 * MIN, labels: ['team:web', 'region:eu'] });
    expect(parseDoraDeployment({ data: { attributes: { started_at: ns(T) } } }).errors).toEqual(['data.attributes.service is required']);
    expect(parseDoraDeployment({ data: { attributes: { service: 's', started_at: ns(T), git: { commit_sha: 'main' } } } }).errors).toEqual([
      'data.attributes.git.commit_sha must be a hex commit id',
    ]);

    const a = parseDoraFailure({ data: { attributes: { service: 'shop', name: 'Errors', started_at: ns(T) } } }).items[0]!;
    const b = parseDoraFailure({ data: { attributes: { services: ['shop'], name: 'Errors', started_at: ns(T), finished_at: ns(T + HOUR) } } }).items[0]!;
    expect(a.services).toEqual(['shop']);
    // Without an id, the started and resolved reports of one incident share a key.
    expect(a.key).toBe(b.key);
    expect(b.finishedAt).toBe(T + HOUR);
    expect(parseDoraFailure({ data: { attributes: { team: 'web', started_at: ns(T) } } }).items[0]!.team).toBe('web');
    expect(parseDoraFailure({ data: { attributes: { started_at: ns(T) } } }).errors).toEqual(['data.attributes.services (or team) is required']);
  });
});

describe('DORA intake', () => {
  it('records a deployment and answers like Datadog', async () => {
    const res = await dd(
      '/api/v2/dora/deployment',
      doraDeployment({ service: 'payments', id: 'pay-1', team: 'money', version: 'v7', started_at: ns(T), finished_at: ns(T + 4 * MIN), git: { repository_url: 'https://github.com/acme/payments', commit_sha: shaOf('pay-7') } }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { id: 'pay-1', type: 'dora_deployment' } });
    const [d] = (await deploymentsOf('payments')) as [Deployment];
    expect(d).toMatchObject({ service: 'payments', env: 'prod', version: 'v7', provider: 'datadog', repo: 'acme/payments', sha: shaOf('pay-7'), status: 'success', durationMs: 4 * MIN, failed: false });
    expect(d.labels).toContain('team:money');

    // Re-sent (datadog-ci retries): the same deployment.
    await dd('/api/v2/dora/deployment', doraDeployment({ service: 'payments', id: 'pay-1', version: 'v7', started_at: ns(T), finished_at: ns(T + 4 * MIN) }));
    expect(await deploymentsOf('payments')).toHaveLength(1);
  });

  it('accepts a list of deployments and answers with a list', async () => {
    const res = await dd('/api/v2/dora/deployment', {
      data: [
        { attributes: { service: 'ledger', env: 'production', version: 'a', started_at: ns(T + HOUR) } },
        { attributes: { service: 'ledger', env: 'production', version: 'b', started_at: ns(T + 2 * HOUR), finished_at: ns(T + 2 * HOUR + MIN) } },
      ],
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ id: string; type: string }> };
    expect(body.data).toHaveLength(2);
    expect(body.data.every((x) => x.type === 'dora_deployment' && x.id)).toBe(true);
    expect((await deploymentsOf('ledger')).map((d) => d.version)).toEqual(['b', 'a']);
  });

  it('rejects invalid bodies and missing keys with JSON:API errors', async () => {
    const bad = await dd('/api/v2/dora/deployment', doraDeployment({ started_at: ns(T) }));
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ errors: [{ status: '400', title: 'Bad Request', detail: 'data.attributes.service is required' }] });

    const anon = await h.send('POST', '/api/v2/dora/failure', { data: { attributes: { service: 'x', started_at: ns(T) } } }, { key: null });
    expect(anon.statusCode).toBe(401);
    expect(anon.json().errors[0]).toMatchObject({ status: '401', title: 'Unauthorized' });

    const xml = await dd('/api/v2/ci/pipeline', '<x/>', { 'content-type': 'application/xml' });
    expect(xml.statusCode).toBe(415);
    expect(xml.json().errors[0].status).toBe('415');
  });

  it('attributes a failure to the deploy that caused it, and records its recovery', async () => {
    const deploy = (version: string, at: number) =>
      dd('/api/v2/dora/deployment', doraDeployment({ service: 'checkout', version, started_at: ns(at), finished_at: ns(at + 5 * MIN) }));
    await deploy('v1', T);
    await deploy('v2', T + 3 * HOUR);
    const started = T + 3 * HOUR + 35 * MIN;
    const incident = (attrs: Json) => ({ data: { attributes: { services: ['checkout'], name: 'Checkout errors', severity: 'SEV-2', started_at: ns(started), ...attrs } } });

    const res = await dd('/api/v2/dora/failure', incident({ id: 'inc-9' }));
    expect(res.statusCode).toBe(200);
    const [v2, v1] = (await deploymentsOf('checkout')) as [Deployment, Deployment];
    expect(res.json()).toEqual({ data: { id: 'inc-9', type: 'dora_failure' }, meta: { deployments: [v2.id] } });
    expect(v2).toMatchObject({ version: 'v2', failed: true, failureReason: 'incident', failureDetail: 'Incident "Checkout errors" (SEV-2) started 30 min after the deploy', recoveredAt: null });
    expect(v1.failed).toBe(false);

    // The resolved report (through the deprecated /incident route) sets the recovery.
    const resolved = await dd('/api/v2/dora/incident', incident({ id: 'inc-9', finished_at: ns(started + 50 * MIN) }));
    expect(resolved.statusCode).toBe(200);
    const after = (await deploymentsOf('checkout')).find((d) => d.version === 'v2')!;
    expect(after).toMatchObject({ failed: true, recoveredAt: iso(started + 50 * MIN), recoveryMs: 50 * MIN });

    const events = await h.opsvorn.ctx.db
      .select()
      .from(changeEvents)
      .where(and(eq(changeEvents.source, 'datadog'), eq(changeEvents.kind, 'alert'), eq(changeEvents.service, 'checkout')));
    expect(events.map((e) => e.title).sort()).toEqual(['Incident resolved: Checkout errors', 'Incident started: Checkout errors']);
  });

  it('pins a failure to the reported version, and resolves a team to its services', async () => {
    await dd('/api/v2/dora/deployment', doraDeployment({ service: 'billing', version: 'b1', started_at: ns(T), finished_at: ns(T + MIN) }));
    await dd('/api/v2/dora/deployment', doraDeployment({ service: 'billing', version: 'b2', started_at: ns(T + HOUR), finished_at: ns(T + HOUR + MIN) }));
    await dd('/api/v2/dora/failure', { data: { attributes: { services: ['billing'], version: 'b1', started_at: ns(T + 2 * HOUR) } } });
    const billing = await deploymentsOf('billing');
    expect(billing.filter((d) => d.failed).map((d) => d.version)).toEqual(['b1']);

    await h.opsvorn.ctx.db.insert(serviceDefinitions).values({ service: 'search', team: 'Discovery' });
    await dd('/api/v2/dora/deployment', doraDeployment({ service: 'search', version: 's1', started_at: ns(T), finished_at: ns(T + MIN) }));
    const res = await dd('/api/v2/dora/failure', { data: { attributes: { team: 'discovery', started_at: ns(T + 2 * HOUR), finished_at: ns(T + 3 * HOUR) } } });
    const [search] = (await deploymentsOf('search')) as [Deployment];
    expect(res.json().meta.deployments).toEqual([search.id]);
    expect(search).toMatchObject({ failed: true, failureReason: 'incident', recoveryMs: HOUR });

    // Nothing deployed: still recorded on the timeline, attributed to no deployment.
    const none = await dd('/api/v2/dora/failure', { data: { attributes: { services: ['nowhere'], started_at: ns(T) } } });
    expect(none.statusCode).toBe(200);
    expect(none.json().meta.deployments).toEqual([]);
  });
});

describe('CI Visibility pipeline intake', () => {
  const REPO = 'https://github.com/acme/checkout.git';
  const event = (resource: Json) => ({ data: { attributes: { provider_name: 'custom', resource } } });
  const job = (uid: string, id: string, name: string, extra: Json = {}) =>
    event({ level: 'job', id, name, pipeline_unique_id: uid, pipeline_name: 'build', start: iso(T + MIN), end: iso(T + 4 * MIN), status: 'success', url: `https://ci.example.com/${uid}/${id}`, ...extra });
  const pipelineEvent = (uid: string, extra: Json = {}) =>
    event({
      level: 'pipeline',
      unique_id: uid,
      name: 'build',
      url: `https://ci.example.com/${uid}`,
      start: iso(T),
      end: iso(T + 5 * MIN),
      status: 'success',
      partial_retry: false,
      pipeline_id: '57',
      git: { repository_url: REPO, sha: shaOf(uid), branch: 'main', default_branch: 'main', author_name: 'Dana Dev', author_email: 'dana@example.com' },
      ...extra,
    });
  const meta = (res: { json(): unknown }) => (res.json() as { meta: { accepted: number; runs: string[]; waiting: number; errors: string[] } }).meta;
  const detail = (id: string) => h.api<CiRunDetail>('GET', `/ci/runs/${id}`);

  it('holds job and step events until their pipeline event places them', async () => {
    const first = await dd(
      '/api/v2/ci/pipeline',
      job('run-a', 'j-unit', 'unit', { status: 'error', error: { type: 'AssertionError', message: 'expected 3 to equal 4' }, node: { name: 'runner-7', hostname: 'ip-10-0-0-7' }, stage_name: 'test' }),
    );
    expect(first.statusCode).toBe(202);
    expect(meta(first)).toEqual({ accepted: 1, runs: [], waiting: 1, errors: [] });

    const steps = await dd('/api/v2/ci/pipeline', {
      data: [
        { attributes: { resource: { level: 'step', name: 'npm test', job_id: 'j-unit', pipeline_unique_id: 'run-a', pipeline_name: 'build', start: iso(T + 2 * MIN), end: iso(T + 4 * MIN), status: 'error' } } },
        { attributes: { resource: { level: 'step', name: 'npm ci', job_name: 'unit', pipeline_unique_id: 'run-a', pipeline_name: 'build', start: iso(T + MIN), end: iso(T + 2 * MIN), status: 'success' } } },
      ],
    });
    expect(meta(steps)).toMatchObject({ accepted: 2, runs: [], waiting: 3 });

    const done = await dd('/api/v2/ci/pipeline', pipelineEvent('run-a', { status: 'error' }));
    const m = meta(done);
    expect(m).toMatchObject({ accepted: 1, waiting: 0 });
    expect(m.runs).toHaveLength(1);

    const d = await detail(m.runs[0]!);
    expect(d.run).toMatchObject({ provider: 'datadog', repo: 'acme/checkout', pipeline: 'build', runId: 'dd:run-a', number: 57, branch: 'main', status: 'failed', defaultBranch: true, author: 'Dana Dev', durationMs: 5 * MIN });
    expect(d.jobs).toHaveLength(1);
    expect(d.jobs[0]).toMatchObject({ externalId: 'j-unit', name: 'unit', stage: 'test', status: 'failed', runner: 'runner-7', failureReason: 'expected 3 to equal 4' });
    expect(d.jobs[0]!.steps.map((s) => [s.number, s.name, s.status])).toEqual([
      [1, 'npm ci', 'success'],
      [2, 'npm test', 'failed'],
    ]);
  });

  it('shows a job with git details at once, then completes the run from the pipeline event', async () => {
    const early = await dd('/api/v2/ci/pipeline', job('run-b', 'j-lint', 'lint', { git: { repository_url: REPO, sha: shaOf('run-b'), branch: 'refs/heads/feature/x' } }));
    const [runId] = meta(early).runs as [string];
    expect((await detail(runId)).run).toMatchObject({ status: 'running', branch: 'feature/x', pipeline: 'build' });

    // A later job without git joins the stored run.
    const late = await dd('/api/v2/ci/pipeline', job('run-b', 'j-unit', 'unit'));
    expect(meta(late)).toMatchObject({ runs: [runId], waiting: 0 });

    const done = await dd('/api/v2/ci/pipeline', pipelineEvent('run-b', { git: { repository_url: REPO, sha: shaOf('run-b'), branch: 'feature/x', default_branch: 'main' } }));
    expect(meta(done).runs).toEqual([runId]);
    const d = await detail(runId);
    expect(d.run).toMatchObject({ status: 'success', defaultBranch: false, number: 57 });
    expect(d.jobs.map((j) => j.name).sort()).toEqual(['lint', 'unit']);
  });

  it('accepts stage events and a whole run in one request', async () => {
    const stage = await dd('/api/v2/ci/pipeline', event({ level: 'stage', id: 's1', name: 'test', pipeline_unique_id: 'run-c', pipeline_name: 'build', start: iso(T), end: iso(T + MIN), status: 'success' }));
    expect(stage.statusCode).toBe(202);
    expect(meta(stage)).toMatchObject({ accepted: 1, runs: [] });

    const all = await dd('/api/v2/ci/pipeline', {
      data: [job('run-c', 'j1', 'compile').data, job('run-c', 'j2', 'package').data, pipelineEvent('run-c').data, { attributes: { resource: { level: 'nope' } } }],
    });
    const m = meta(all);
    expect(m).toMatchObject({ accepted: 3, errors: ['data[3].attributes.resource.level must be pipeline, stage, job or step'] });
    expect((await detail(m.runs[0]!)).jobs).toHaveLength(2);

    const none = await dd('/api/v2/ci/pipeline', { data: [{ attributes: { resource: { level: 'nope' } } }] });
    expect(none.statusCode).toBe(400);
    expect(none.json().errors[0]).toMatchObject({ status: '400', detail: 'data[0].attributes.resource.level must be pipeline, stage, job or step' });
  });
});
