import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataJobDetail, DataOverview, DataSetupInfo, DatasetDetail, ImpactResult, LineageGraph } from '../src/shared/dataobs';
import { PRODUCERS, sampleRunEvents, type SampleRun } from '../src/telemetry/dataobs/sample';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const WH = 'postgres://warehouse:5432';

describe('data observability API', () => {
  let h: Harness;
  let viewer = '';
  let responder = '';

  const dagRun = async (start: number, opts: { fail?: boolean; owner?: string } = {}) => {
    const runId = randomUUID();
    const parent = { runId, namespace: 'airflow-prod', name: 'orders_etl' };
    const runs: SampleRun[] = [
      { producer: PRODUCERS.airflow, namespace: 'airflow-prod', name: 'orders_etl', runId, start, end: start + 20 * MIN, dag: { schedule: '0 2 * * *', owner: opts.owner ?? 'data-eng', description: 'Loads orders' }, error: opts.fail ? 'Task load failed' : undefined },
      {
        producer: PRODUCERS.airflow,
        namespace: 'airflow-prod',
        name: 'orders_etl.extract',
        start: start + MIN,
        end: start + 5 * MIN,
        parent,
        outputs: [{ namespace: WH, name: 'shop.raw.orders', rows: 1000, fields: [['id', 'bigint'], ['email', 'text']] }],
      },
      {
        producer: PRODUCERS.airflow,
        namespace: 'airflow-prod',
        name: 'orders_etl.load',
        start: start + 6 * MIN,
        end: start + 19 * MIN,
        parent,
        upstream: ['extract'],
        inputs: [{ namespace: WH, name: 'shop.raw.orders' }],
        outputs: [
          {
            namespace: WH,
            name: 'shop.marts.orders_daily',
            rows: 30,
            fields: [['day', 'date'], ['orders', 'bigint']],
            columnLineage: { orders: [{ namespace: WH, name: 'shop.raw.orders', field: 'id', transformation: 'COUNT' }] },
          },
        ],
        error: opts.fail ? 'KeyError: amount' : undefined,
      },
    ];
    const res = await h.send('POST', '/api/v1/lineage', runs.flatMap(sampleRunEvents));
    expect(res.statusCode).toBe(201);
    return runId;
  };

  const job = async (name: string) => {
    const { jobs } = await h.api<{ jobs: Json[] }>('GET', `/data/jobs?q=${encodeURIComponent(name)}`);
    const j = jobs.find((x) => x.name === name);
    expect(j, name).toBeTruthy();
    return j!;
  };
  const dataset = async (name: string) => {
    const { datasets } = await h.api<{ datasets: Json[] }>('GET', `/data/datasets?q=${encodeURIComponent(name)}`);
    const d = datasets.find((x) => x.name === name);
    expect(d, name).toBeTruthy();
    return d!;
  };

  beforeAll(async () => {
    h = await bootIntake();
    viewer = (await h.addUser('vera', 'viewer')).cookie;
    responder = (await h.addUser('rob', 'responder')).cookie;
    await dagRun(Date.now() - 3 * HOUR, { fail: true });
    await dagRun(Date.now() - HOUR);
  });

  afterAll(async () => {
    await h?.close();
  });

  it('validates input', async () => {
    const bad = async (method: string, path: string, body: unknown, pattern: RegExp) => {
      const res = await h.apiRaw(method, path, body);
      expect(res.statusCode, `${method} ${path}`).toBe(400);
      expect(res.json().error).toMatch(pattern);
    };
    await bad('POST', '/data/monitors', { name: '', type: 'job_failed', target: { kind: 'job' } }, /Name is required/);
    await bad('POST', '/data/monitors', { name: 'x', type: 'nope', target: { kind: 'job' } }, /type/);
    await bad('POST', '/data/monitors', { name: 'x', type: 'volume', target: { kind: 'job' } }, /monitors target datasets/);
    await bad('POST', '/data/monitors', { name: 'x', type: 'volume', target: { kind: 'dataset' }, config: { minRows: 10, maxRows: 5 } }, /minimum row count is above the maximum/);
    await bad('POST', '/data/connections', { name: 'x', host: '', database: 'd', user: 'u' }, /Host is required/);
    await bad('POST', '/data/checks', { connectionId: randomUUID(), name: 'x', type: 'null_pct', table: 'orders', threshold: 1 }, /Column is required/);
    await bad('GET', '/data/lineage/impact?node=orders', undefined, /job:<id> or dataset:<id>/);
    expect((await h.apiRaw('GET', `/data/jobs/${randomUUID()}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', `/data/datasets/${randomUUID()}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', '/data/runs/not-a-run')).statusCode).toBe(404);
    expect((await h.apiRaw('GET', `/data/lineage/impact?node=dataset:${randomUUID()}`)).statusCode).toBe(404);
    expect((await h.apiRaw('POST', '/data/checks', { connectionId: randomUUID(), name: 'x', type: 'row_count', table: 'orders', threshold: 1 })).statusCode).toBe(404);
  });

  it('lets people edit jobs and hand fields back to the integration', async () => {
    const etl = await job('orders_etl');
    expect(etl).toMatchObject({ owner: 'data-eng', schedule: '0 2 * * *', integration: 'airflow', childCount: 2, lastState: 'success' });

    let detail = await h.api<DataJobDetail>('PATCH', `/data/jobs/${etl.id}`, { owner: 'platform-team', schedule: '@hourly', tags: ['tier-1', 'tier-1'], slaMinutes: 90 });
    expect(detail.job).toMatchObject({ owner: 'platform-team', schedule: '0 * * * *', tags: ['tier-1'], slaMinutes: 90 });
    expect([...detail.job.manual].sort()).toEqual(['owner', 'schedule', 'tags']);
    const invalid = await h.apiRaw('PATCH', `/data/jobs/${etl.id}`, { schedule: 'every day' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toMatch(/Invalid schedule/);

    // New events keep the edited fields.
    await dagRun(Date.now() - 30 * MIN, { owner: 'someone-else' });
    detail = await h.api<DataJobDetail>('GET', `/data/jobs/${etl.id}`);
    expect(detail.job).toMatchObject({ owner: 'platform-team', schedule: '0 * * * *' });

    detail = await h.api<DataJobDetail>('PATCH', `/data/jobs/${etl.id}`, { reset: ['owner', 'schedule'] });
    expect(detail.job.manual).toEqual(['tags']);
    await dagRun(Date.now() - 20 * MIN, { owner: 'someone-else' });
    detail = await h.api<DataJobDetail>('GET', `/data/jobs/${etl.id}`);
    expect(detail.job).toMatchObject({ owner: 'someone-else', schedule: '0 2 * * *', tags: ['tier-1'] });
    expect(detail.children.map((c) => c.name).sort()).toEqual(['orders_etl.extract', 'orders_etl.load']);
    expect(detail.stats.runs).toBe(4);
    expect(detail.stats.failed).toBe(1);
  });

  it('lets people edit datasets', async () => {
    const daily = await dataset('shop.marts.orders_daily');
    const detail = await h.api<DatasetDetail>('PATCH', `/data/datasets/${daily.id}`, { description: 'Orders per day', owner: 'analytics', tags: ['finance', 'finance'] });
    expect(detail.dataset).toMatchObject({ description: 'Orders per day', owner: 'analytics', tags: ['finance'] });
    expect([...detail.dataset.manual].sort()).toEqual(['description', 'owner', 'tags']);
    expect(detail.fields.map((f) => f.name)).toEqual(['day', 'orders']);
    expect(detail.columnLineage).toEqual([expect.objectContaining({ fromField: 'id', toField: 'orders', transformation: 'COUNT' })]);
    expect(detail.producers.map((p) => p.name)).toEqual(['orders_etl.load']);
    expect(detail.upstream.map((u) => u.name)).toEqual(['shop.raw.orders']);
    expect((await h.apiRaw('PATCH', `/data/datasets/${daily.id}`, { owner: 'x' }, viewer)).statusCode).toBe(403);
  });

  it('serves lineage, impact and search', async () => {
    const raw = await dataset('shop.raw.orders');
    const daily = await dataset('shop.marts.orders_daily');
    const load = await job('orders_etl.load');
    const etl = await job('orders_etl');

    const graph = await h.api<LineageGraph>('GET', `/data/lineage?focus=dataset:${raw.id}`);
    expect(graph.focus).toBe(`dataset:${raw.id}`);
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        { from: `dataset:${raw.id}`, to: `job:${load.id}` },
        { from: `job:${load.id}`, to: `dataset:${daily.id}` },
      ]),
    );
    expect(graph.columns).toEqual([expect.objectContaining({ fromDataset: `dataset:${raw.id}`, toDataset: `dataset:${daily.id}`, toField: 'orders' })]);
    const loadNode = graph.nodes.find((n) => n.id === `job:${load.id}`)!;
    expect(loadNode).toMatchObject({ kind: 'job', type: 'airflow', label: 'load', state: 'success' });

    // Collapsed: the tasks fold into the DAG.
    const collapsed = await h.api<LineageGraph>('GET', '/data/lineage?collapse=true');
    const jobNodes = collapsed.nodes.filter((n) => n.kind === 'job').map((n) => n.name);
    expect(jobNodes).toEqual(['orders_etl']);
    expect(collapsed.edges).toEqual(expect.arrayContaining([{ from: `job:${etl.id}`, to: `dataset:${daily.id}` }]));

    const impact = await h.api<ImpactResult>('GET', `/data/lineage/impact?node=dataset:${raw.id}`);
    expect(impact.root.name).toBe('shop.raw.orders');
    expect(impact.datasets.map((d) => [d.name, d.depth])).toEqual([['shop.marts.orders_daily', 1]]);
    expect(impact.jobs.map((j) => j.name)).toEqual(['orders_etl.load']);
    expect(impact.owners).toContain('analytics');
    const dagImpact = await h.api<ImpactResult>('GET', `/data/lineage/impact?node=job:${etl.id}`);
    expect(dagImpact.datasets.map((d) => d.name).sort()).toEqual(['shop.marts.orders_daily', 'shop.raw.orders']);

    const search = await h.api<{ jobs: Json[]; datasets: Json[] }>('GET', '/data/search?q=orders');
    expect(search.jobs.map((j) => j.name)).toContain('orders_etl');
    expect(search.datasets.map((d) => d.name).sort()).toEqual(['shop.marts.orders_daily', 'shop.raw.orders']);
    expect(await h.api('GET', '/data/search?q=')).toEqual({ jobs: [], datasets: [] });
  });

  it('serves runs as traces with a Gantt chart', async () => {
    const etl = await job('orders_etl');
    const { runs } = await h.api<{ runs: Json[] }>('GET', `/data/runs?jobId=${etl.id}`);
    expect(runs.map((r) => r.state)).toEqual(['success', 'success', 'success', 'failed']);
    const failed = runs[3]!;
    const detail = await h.api<Json>('GET', `/data/runs/${failed.runId}`);
    expect(detail.run).toMatchObject({ state: 'failed', errorMessage: 'Task load failed', childCount: 2 });
    expect(detail.gantt.map((g: Json) => [g.label, g.state])).toEqual([
      ['extract', 'success'],
      ['load', 'failed'],
    ]);
    expect(detail.criticalPath).toHaveLength(2);
    expect((await h.api<Json>('GET', `/data/runs/${failed.id}`)).run.runId).toBe(failed.runId);
    const { events } = await h.api<{ events: Json[] }>('GET', `/data/runs/${failed.runId}/events`);
    expect(events.map((e) => e.eventType)).toEqual(['START', 'FAIL']);
    const { groups } = await h.api<{ groups: Json[] }>('GET', `/data/jobs/${etl.id}/failures`);
    expect(groups.map((g) => [g.message, g.count]).sort()).toEqual([
      ['KeyError: amount', 1],
      ['Task load failed', 1],
    ]);
    expect(groups.find((g) => g.message === 'KeyError: amount')!.jobs).toEqual(['orders_etl.load']);
  });

  it('summarises the estate and explains the setup', async () => {
    const overview = await h.api<DataOverview>('GET', '/data/overview');
    expect(overview.counts).toMatchObject({ jobs: 3, datasets: 2, runs24h: 4, failedRuns24h: 1 });
    expect(overview.runsByHour).toHaveLength(24);
    expect(overview.recentRuns.length).toBeGreaterThan(0);

    const setup = await h.api<DataSetupInfo>('GET', '/data/setup');
    expect(setup).toMatchObject({ lineageUrl: 'http://opsvorn.test/api/v1/lineage', dbtUploadUrl: 'http://opsvorn.test/api/v1/data/dbt/runs', jobs: 3 });
    expect(setup.ingestKeys).toBeGreaterThanOrEqual(1);
    expect(setup.producers).toEqual([expect.objectContaining({ integration: 'airflow', producer: PRODUCERS.airflow })]);

    const { templates, types } = await h.api<{ templates: Json[]; types: Json }>('GET', '/data/monitors/templates');
    expect(templates.length).toBeGreaterThan(3);
    expect(Object.keys(types)).toEqual(expect.arrayContaining(['job_failed', 'job_late', 'freshness', 'volume', 'schema_change', 'dbt_test']));
  });

  it('lets responders resolve issues by hand', async () => {
    const { monitor } = await h.api<{ monitor: Json }>('POST', '/data/monitors', {
      name: 'Raw orders fresh',
      type: 'freshness',
      target: { kind: 'dataset', pattern: '*raw.orders' },
      config: { maxHours: 0.1 },
    });
    expect(monitor.state).toBe('alert');
    const [issue] = (await h.api<{ issues: Json[] }>('GET', `/data/issues?monitorId=${monitor.id}`)).issues;
    expect(issue).toMatchObject({ status: 'open', type: 'freshness', entityKind: 'dataset' });
    expect((await h.apiRaw('POST', `/data/issues/${issue!.id}/resolve`, {}, viewer)).statusCode).toBe(403);
    const resolved = await h.api<{ issue: Json }>('POST', `/data/issues/${issue!.id}/resolve`, {}, responder);
    expect(resolved.issue).toMatchObject({ status: 'resolved' });
    expect((await h.api<{ issue: Json }>('GET', `/data/issues/${issue!.id}`)).issue.status).toBe('resolved');
    expect((await h.apiRaw('GET', '/data/issues/999999')).statusCode).toBe(404);
  });

  it('enforces roles on every kind of write', async () => {
    expect((await h.apiRaw('GET', '/data/overview', undefined, '')).statusCode).toBe(401);
    expect((await h.apiRaw('GET', '/data/overview', undefined, viewer)).statusCode).toBe(200);
    const etl = await job('orders_etl');
    const monitor = { name: 'ETL failed', type: 'job_failed', target: { kind: 'job', ids: [etl.id] } };
    expect((await h.apiRaw('POST', '/data/monitors/preview', monitor, viewer)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/data/monitors', monitor, viewer)).statusCode).toBe(403);
    expect((await h.apiRaw('PATCH', `/data/jobs/${etl.id}`, { owner: 'x' }, viewer)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/data/monitors', monitor, responder)).statusCode).toBe(201);

    const connection = { name: 'Warehouse', host: '127.0.0.1', port: 1, database: 'shop', user: 'opsvorn', password: 'pw' };
    expect((await h.apiRaw('POST', '/data/connections', connection, responder)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/data/connections/test', connection, responder)).statusCode).toBe(403);
    const created = await h.apiRaw('POST', '/data/connections', connection);
    expect(created.statusCode).toBe(201);
    const connId = created.json().connection.id as string;
    expect((await h.apiRaw('GET', `/data/connections/${connId}`, undefined, viewer)).statusCode).toBe(200);
    expect((await h.apiRaw('DELETE', `/data/connections/${connId}`, undefined, responder)).statusCode).toBe(403);

    const rowCount = { connectionId: connId, name: 'Orders exist', type: 'row_count', table: 'billing.invoices', op: '>=', threshold: 1 };
    expect((await h.apiRaw('POST', '/data/checks', rowCount, viewer)).statusCode).toBe(403);
    const check = await h.apiRaw('POST', '/data/checks', rowCount, responder);
    expect(check.statusCode).toBe(201);
    expect(check.json().check).toMatchObject({ connectionName: 'Warehouse', everyMinutes: 60, severity: 'warning', enabled: true });
    const custom = await h.apiRaw('POST', '/data/checks', { connectionId: connId, name: 'Custom', type: 'custom_sql', sql: 'select 1', threshold: 0 }, responder);
    expect(custom.statusCode).toBe(403);
    expect(custom.json().error).toMatch(/admin role/);
    expect((await h.apiRaw('POST', '/data/checks', { connectionId: connId, name: 'Custom', type: 'custom_sql', sql: 'select 1', threshold: 0 })).statusCode).toBe(201);
    // A responder may not edit a custom SQL check into something else either.
    const { checks } = await h.api<{ checks: Json[] }>('GET', `/data/checks?connectionId=${connId}`);
    const customId = checks.find((c) => c.type === 'custom_sql')!.id as string;
    expect((await h.apiRaw('PUT', `/data/checks/${customId}`, rowCount, responder)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `/data/checks/${customId}`, undefined, responder)).statusCode).toBe(403);
  });
});
