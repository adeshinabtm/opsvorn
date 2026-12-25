import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataJobRow, DataRunDetail, DatasetDetail, LineageGraph } from '../src/shared/dataobs';
import { PRODUCERS, sampleRunEvents, SCHEMA_URL, type SampleRun } from '../src/telemetry/dataobs/sample';
import { traceIdFor } from '../src/telemetry/dataobs/util';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const PG = 'postgres://warehouse.acme.internal:5432';

let h: Harness;
beforeAll(async () => {
  h = await bootIntake();
});
afterAll(async () => {
  await h?.close();
});

async function post(events: unknown, opts: { key?: string | null; headers?: Record<string, string> } = {}) {
  const res = await h.send('POST', '/api/v1/lineage', events as Json, opts);
  return { status: res.statusCode, body: res.json() as Json };
}

const jobByName = async (name: string): Promise<DataJobRow> => {
  const { jobs } = await h.api<{ jobs: DataJobRow[] }>('GET', `/data/jobs?q=${encodeURIComponent(name)}&limit=50`);
  const job = jobs.find((j) => j.name === name);
  if (!job) throw new Error(`job ${name} not found in ${jobs.map((j) => j.name).join(', ')}`);
  return job;
};

const datasetByName = async (name: string) => {
  const { datasets } = await h.api<{ datasets: Array<{ id: string; name: string }> }>('GET', `/data/datasets?q=${encodeURIComponent(name)}`);
  const d = datasets.find((x) => x.name === name);
  if (!d) throw new Error(`dataset ${name} not found`);
  return h.api<DatasetDetail>('GET', `/data/datasets/${d.id}`);
};

/** An Airflow DAG run (Airflow OpenLineage provider shape) with four tasks; load_warehouse fails once, then succeeds. */
function airflowDagRun(start: number) {
  const dag = { runId: randomUUID(), namespace: 'airflow-prod', name: 'daily_orders_etl' };
  const task = (name: string, offset: number, minutes: number, extra: Partial<SampleRun> = {}): SampleRun => ({
    producer: PRODUCERS.airflow,
    namespace: dag.namespace,
    name: `daily_orders_etl.${name}`,
    start: start + offset * MIN,
    end: start + (offset + minutes) * MIN,
    parent: dag,
    attempt: 1,
    ...extra,
  });
  const rawOrders = { namespace: PG, name: 'analytics.raw.orders', fields: [['order_id', 'bigint'], ['customer_id', 'bigint'], ['amount', 'numeric'], ['currency', 'text']] as Array<[string, string]> };
  const runs: SampleRun[] = [
    {
      producer: PRODUCERS.airflow,
      namespace: dag.namespace,
      name: dag.name,
      runId: dag.runId,
      start,
      end: start + 40 * MIN,
      dag: { schedule: '0 2 * * *', owner: 'data-eng', tags: ['orders', 'etl'], description: 'Loads yesterday’s orders into the warehouse' },
      nominal: { start },
    },
    task('extract_orders', 1, 5, { outputs: [{ ...rawOrders, rows: 1200 }] }),
    task('transform_orders', 7, 8, {
      upstream: ['extract_orders'],
      sql: 'INSERT INTO analytics.staging.orders_clean SELECT order_id, customer_id, amount * fx.rate AS amount_usd FROM analytics.raw.orders JOIN fx USING (currency)',
      inputs: [rawOrders],
      outputs: [
        {
          namespace: PG,
          name: 'analytics.staging.orders_clean',
          fields: [['order_id', 'bigint'], ['customer_id', 'bigint'], ['amount_usd', 'numeric']],
          rows: 1180,
          columnLineage: {
            order_id: [{ namespace: PG, name: 'analytics.raw.orders', field: 'order_id' }],
            amount_usd: [
              { namespace: PG, name: 'analytics.raw.orders', field: 'amount', transformation: 'DIRECT/TRANSFORMATION' },
              { namespace: PG, name: 'analytics.raw.orders', field: 'currency', transformation: 'INDIRECT/JOIN' },
            ],
          },
        },
      ],
    }),
    task('load_warehouse', 16, 3, { upstream: ['transform_orders'], error: 'psycopg2.OperationalError: could not connect to server: Connection refused', inputs: [{ namespace: PG, name: 'analytics.staging.orders_clean' }] }),
    task('load_warehouse', 21, 9, {
      attempt: 2,
      upstream: ['transform_orders'],
      inputs: [{ namespace: PG, name: 'analytics.staging.orders_clean' }],
      outputs: [{ namespace: PG, name: 'analytics.marts.fct_orders', fields: [['order_id', 'bigint'], ['amount_usd', 'numeric']], rows: 1180 }],
    }),
    task('refresh_revenue_dashboard', 31, 6, { upstream: ['load_warehouse'], inputs: [{ namespace: PG, name: 'analytics.marts.fct_orders' }] }),
  ];
  return { dag, events: runs.flatMap(sampleRunEvents) };
}

describe('OpenLineage intake', () => {
  const start = Date.now() - 3 * HOUR;
  const { dag, events } = airflowDagRun(start);

  it('ingests an Airflow DAG run and treats retried deliveries as duplicates', async () => {
    const first = await post(events);
    expect(first.status).toBe(201);
    expect(first.body).toEqual({ accepted: events.length, duplicates: 0, rejected: 0 });
    const again = await post(events);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ accepted: 0, duplicates: events.length, rejected: 0 });

    const pipeline = await jobByName('daily_orders_etl');
    expect(pipeline).toMatchObject({
      integration: 'airflow',
      jobType: 'DAG',
      schedule: '0 2 * * *',
      owner: 'data-eng',
      parentJobId: null,
      childCount: 4,
      lastState: 'success',
      lastDurationMs: 40 * MIN,
    });
    expect(pipeline.tags).toEqual(['orders', 'etl']);
    const load = await jobByName('daily_orders_etl.load_warehouse');
    expect(load).toMatchObject({ jobType: 'TASK', parentName: 'daily_orders_etl', lastState: 'success', schedule: null });

    const { jobs: topLevel } = await h.api<{ jobs: DataJobRow[] }>('GET', '/data/jobs?topLevel=true');
    expect(topLevel.map((j) => j.name)).toEqual(['daily_orders_etl']);
  });

  it('builds the run Gantt with retries and the critical path', async () => {
    const detail = await h.api<DataRunDetail>('GET', `/data/runs/${dag.runId}`);
    expect(detail.run).toMatchObject({ state: 'success', synthetic: false, childCount: 5, traceId: traceIdFor(dag.runId) });
    expect(detail.gantt.map((g) => g.label)).toEqual(['extract_orders', 'transform_orders', 'load_warehouse', 'refresh_revenue_dashboard']);
    const load = detail.gantt.find((g) => g.label === 'load_warehouse')!;
    expect(load.bars.map((b) => [b.attempt, b.state])).toEqual([
      [1, 'failed'],
      [2, 'success'],
    ]);
    expect(load.bars[0]!.errorMessage).toContain('Connection refused');
    expect(load.state).toBe('success');
    const ids = new Map(detail.gantt.map((g) => [g.label, g.jobId]));
    expect(detail.criticalPath).toEqual(['extract_orders', 'transform_orders', 'load_warehouse', 'refresh_revenue_dashboard'].map((l) => ids.get(l)));
    expect(detail.gantt.every((g) => g.critical)).toBe(true);
    // The DAG reports no datasets itself, so the page shows its tasks' boundary.
    expect(detail.ioFromTasks).toBe(true);
    expect(detail.outputs.map((d) => d.name)).toEqual(['analytics.raw.orders', 'analytics.staging.orders_clean', 'analytics.marts.fct_orders']);
    expect(detail.inputs).toEqual([]);
    const task = await h.api<DataRunDetail>('GET', `/data/runs/${detail.gantt.find((g) => g.label === 'transform_orders')!.bars[0]!.runId}`);
    expect(task.ioFromTasks).toBe(false);
    expect(task.inputs.map((d) => d.name)).toEqual(['analytics.raw.orders']);

    // The same run by its database id, and its raw events.
    const byId = await h.api<DataRunDetail>('GET', `/data/runs/${detail.run.id}`);
    expect(byId.run.runId).toBe(dag.runId);
    const { events: raw } = await h.api<{ events: Array<{ eventType: string }> }>('GET', `/data/runs/${dag.runId}/events`);
    expect(raw.map((e) => e.eventType)).toEqual(['START', 'COMPLETE']);
  });

  it('emits each run as a span of one trace per pipeline run', async () => {
    const trace = await h.api<{ spans: Array<{ spanId: string; parentSpanId: string | null; resource: string; status: string; service: string }>; errorCount: number }>(
      'GET',
      `/apm/traces/${traceIdFor(dag.runId)}`,
    );
    // The DAG run plus five task attempts.
    expect(trace.spans).toHaveLength(6);
    expect(trace.errorCount).toBe(1);
    const root = trace.spans.find((s) => s.resource === 'daily_orders_etl')!;
    expect(root.parentSpanId).toBeNull();
    expect(trace.spans.filter((s) => s !== root).every((s) => s.parentSpanId === root.spanId)).toBe(true);
    expect(root.service).toBe('airflow-prod');
    const failed = trace.spans.find((s) => s.status === 'error')!;
    expect(failed.resource).toBe('daily_orders_etl.load_warehouse');
  });

  it('records dataset lineage, column lineage, schemas and row counts', async () => {
    const graph = await h.api<LineageGraph>('GET', '/data/lineage');
    const node = (name: string) => graph.nodes.find((n) => n.name === name)!;
    const edge = (from: string, to: string) => graph.edges.some((e) => e.from === node(from).id && e.to === node(to).id);
    expect(edge('daily_orders_etl.extract_orders', 'analytics.raw.orders')).toBe(true);
    expect(edge('analytics.raw.orders', 'daily_orders_etl.transform_orders')).toBe(true);
    expect(edge('daily_orders_etl.transform_orders', 'analytics.staging.orders_clean')).toBe(true);
    expect(edge('daily_orders_etl.load_warehouse', 'analytics.marts.fct_orders')).toBe(true);
    expect(edge('analytics.marts.fct_orders', 'daily_orders_etl.refresh_revenue_dashboard')).toBe(true);
    expect(graph.columns).toContainEqual({
      fromDataset: node('analytics.raw.orders').id,
      fromField: 'amount',
      toDataset: node('analytics.staging.orders_clean').id,
      toField: 'amount_usd',
      transformation: 'DIRECT/TRANSFORMATION',
    });

    // Collapsed, the DAG stands in for its tasks.
    const collapsed = await h.api<LineageGraph>('GET', '/data/lineage?collapse=true');
    expect(collapsed.nodes.filter((n) => n.kind === 'job').map((n) => n.name)).toEqual(['daily_orders_etl']);

    const clean = await datasetByName('analytics.staging.orders_clean');
    expect(clean.dataset).toMatchObject({ platform: 'postgres', rowCount: 1180, schemaVersion: 1 });
    expect(clean.fields.map((f) => [f.name, f.type])).toEqual([
      ['order_id', 'BIGINT'],
      ['customer_id', 'BIGINT'],
      ['amount_usd', 'NUMERIC'],
    ]);
    expect(clean.producers.map((j) => j.name)).toEqual(['daily_orders_etl.transform_orders']);
    expect(clean.consumers.map((j) => j.name)).toEqual(['daily_orders_etl.load_warehouse']);
    expect(clean.upstream.map((d) => d.name)).toEqual(['analytics.raw.orders']);
    expect(clean.downstream.map((d) => d.name)).toEqual(['analytics.marts.fct_orders']);
    expect(clean.versions[0]).toMatchObject({ rowCount: 1180, jobName: 'daily_orders_etl.transform_orders' });

    // Impact of the raw table: everything downstream and the owners to tell.
    const raw = await datasetByName('analytics.raw.orders');
    const impact = await h.api<Json>('GET', `/data/lineage/impact?node=dataset:${raw.dataset.id}`);
    expect(impact.datasets.map((d: Json) => d.name)).toEqual(['analytics.staging.orders_clean', 'analytics.marts.fct_orders']);
    expect(impact.jobs.map((j: Json) => j.name).sort()).toEqual(['daily_orders_etl.load_warehouse', 'daily_orders_etl.refresh_revenue_dashboard', 'daily_orders_etl.transform_orders']);
  });

  it('detects schema changes between writes', async () => {
    const t = Date.now() - HOUR;
    const changed = sampleRunEvents({
      producer: PRODUCERS.airflow,
      namespace: 'airflow-prod',
      name: 'daily_orders_etl.extract_orders',
      start: t,
      end: t + 4 * MIN,
      outputs: [{ namespace: PG, name: 'analytics.raw.orders', fields: [['order_id', 'bigint'], ['customer_id', 'text'], ['amount', 'numeric'], ['channel', 'text']], rows: 1300 }],
    });
    expect((await post(changed)).status).toBe(201);
    const raw = await datasetByName('analytics.raw.orders');
    expect(raw.dataset.schemaVersion).toBe(2);
    expect(raw.dataset.lastChangeBreaking).toBe(true);
    const change = raw.schemaHistory[0]!;
    expect(change).toMatchObject({ fromVersion: 1, toVersion: 2, breaking: true, jobName: 'daily_orders_etl.extract_orders' });
    expect(change.added.map((f) => f.name)).toEqual(['channel']);
    expect(change.removed.map((f) => f.name)).toEqual(['currency']);
    expect(change.retyped).toEqual([{ name: 'customer_id', from: 'BIGINT', to: 'TEXT' }]);
  });

  it('assembles synthetic parents from child events (dbt-ol, Spark) and infers integrations', async () => {
    const t = Date.now() - 2 * HOUR;
    const invocation = { runId: randomUUID(), namespace: 'dbt', name: 'dbt-run-jaffle_shop' };
    const app = { runId: randomUUID(), namespace: 'spark-prod', name: 'recommendations_training' };
    const runs: SampleRun[] = [
      {
        producer: PRODUCERS.dbt,
        namespace: 'dbt',
        name: 'jaffle_shop.stg_orders',
        start: t,
        end: t + MIN,
        parent: invocation,
        jobType: { integration: 'DBT', jobType: 'MODEL' },
        inputs: [{ namespace: PG, name: 'analytics.raw.orders' }],
        outputs: [{ namespace: PG, name: 'analytics.staging.stg_orders', rows: 1300 }],
      },
      {
        producer: PRODUCERS.dbt,
        namespace: 'dbt',
        name: 'jaffle_shop.fct_orders',
        start: t + MIN,
        end: t + 3 * MIN,
        parent: invocation,
        jobType: { integration: 'DBT', jobType: 'MODEL' },
        inputs: [{ namespace: PG, name: 'analytics.staging.stg_orders' }],
        outputs: [{ namespace: PG, name: 'analytics.marts.fct_orders_dbt', rows: 1300 }],
      },
      { producer: PRODUCERS.spark, namespace: app.namespace, name: app.name, runId: app.runId, start: t, end: t + 20 * MIN, jobType: { integration: 'SPARK', jobType: 'APPLICATION' } },
      {
        producer: PRODUCERS.spark,
        namespace: app.namespace,
        name: 'recommendations_training.execute_insert_into_hadoop_fs_relation_command.features',
        start: t + 2 * MIN,
        end: t + 15 * MIN,
        parent: app,
        jobType: { integration: 'SPARK', jobType: 'SQL_JOB' },
        inputs: [{ namespace: PG, name: 'analytics.marts.fct_orders' }],
        outputs: [{ namespace: 's3://acme-ml', name: 'features/recommendations', rows: 50_000 }],
      },
      { producer: PRODUCERS.dagster, namespace: 'dagster', name: 'customer_churn_asset', start: t, end: t + 2 * MIN },
    ];
    const res = await post({ events: runs.flatMap(sampleRunEvents) });
    expect(res.status).toBe(201);
    expect(res.body.rejected).toBe(0);

    const dbtParent = await jobByName('dbt-run-jaffle_shop');
    expect(dbtParent).toMatchObject({ integration: 'dbt', parentJobId: null, childCount: 2, lastState: 'success' });
    const synthetic = await h.api<DataRunDetail>('GET', `/data/runs/${invocation.runId}`);
    expect(synthetic.run).toMatchObject({ synthetic: true, state: 'success', durationMs: 3 * MIN });
    expect(synthetic.gantt.map((g) => g.label)).toEqual(['jaffle_shop.stg_orders', 'jaffle_shop.fct_orders']);

    const spark = await jobByName('recommendations_training');
    expect(spark).toMatchObject({ integration: 'spark', jobType: 'APPLICATION', childCount: 1, lastState: 'success' });
    expect((await jobByName('customer_churn_asset')).integration).toBe('dagster');
    const { integrations } = await h.api<{ integrations: string[] }>('GET', '/data/jobs');
    expect(integrations).toEqual(['airflow', 'dagster', 'dbt', 'spark']);

    const features = await datasetByName('features/recommendations');
    expect(features.dataset.platform).toBe('s3');
    expect(features.upstream.map((d) => d.name)).toEqual(['analytics.marts.fct_orders']);
  });

  it('accepts static lineage (JobEvent) and dataset metadata (DatasetEvent)', async () => {
    const eventTime = new Date().toISOString();
    const res = await post([
      {
        eventTime,
        producer: 'https://example.com/catalog-sync',
        schemaURL: 'https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/JobEvent',
        job: { namespace: 'looker', name: 'revenue_dashboard', facets: { ownership: { owners: [{ name: 'finance-analytics' }] } } },
        inputs: [{ namespace: PG, name: 'analytics.marts.fct_orders' }],
        outputs: [],
      },
      {
        eventTime,
        producer: 'https://example.com/catalog-sync',
        schemaURL: 'https://openlineage.io/spec/2-0-2/OpenLineage.json#/$defs/DatasetEvent',
        dataset: {
          namespace: PG,
          name: 'analytics.marts.dim_customers',
          facets: { schema: { fields: [{ name: 'customer_id', type: 'bigint' }, { name: 'email', type: 'text', description: 'PII' }] }, documentation: { description: 'One row per customer' } },
        },
      },
    ]);
    expect(res.status).toBe(201);
    expect(res.body.accepted).toBe(2);
    const fct = await datasetByName('analytics.marts.fct_orders');
    expect(fct.consumers.map((j) => j.name)).toContain('revenue_dashboard');
    const dim = await datasetByName('analytics.marts.dim_customers');
    expect(dim.dataset.description).toBe('One row per customer');
    expect(dim.fields).toEqual([
      { name: 'customer_id', type: 'BIGINT' },
      { name: 'email', type: 'TEXT', description: 'PII' },
    ]);
  });

  it('records failed assertions with severity warn as warnings', async () => {
    const start = Date.now() - 10 * MIN;
    const events = sampleRunEvents({
      producer: PRODUCERS.dbt,
      namespace: 'dbt-prod',
      name: 'jaffle_shop.stg_payments',
      start,
      end: start + MIN,
      outputs: [
        {
          namespace: PG,
          name: 'analytics.staging.stg_payments',
          rows: 10,
          assertions: [
            { assertion: 'not_null_stg_payments_id', success: true, column: 'id' },
            { assertion: 'accepted_values_stg_payments_method', success: false, column: 'method', severity: 'warn', failures: 2 },
            { assertion: 'unique_stg_payments_id', success: false, column: 'id', failures: 1 },
          ],
        },
      ],
    });
    expect((await post(events)).status).toBe(201);
    const d = await datasetByName('analytics.staging.stg_payments');
    expect(Object.fromEntries(d.tests.map((t) => [t.name, t.latestStatus]))).toEqual({
      not_null_stg_payments_id: 'pass',
      accepted_values_stg_payments_method: 'warn',
      unique_stg_payments_id: 'fail',
    });
  });

  it('authenticates, decodes gzip and reports rejected events', async () => {
    const one = sampleRunEvents({ producer: PRODUCERS.airflow, namespace: 'airflow-prod', name: 'auth_probe', start: Date.now() - MIN, end: Date.now() });
    const noKey = await post(one, { key: null });
    expect(noKey.status).toBe(401);
    const badKey = await post(one, { key: 'vgl_not_a_key' });
    expect(badKey.status).toBe(401);

    const gz = await h.send('POST', '/api/v1/lineage', gzipSync(JSON.stringify(one)), { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    expect(gz.statusCode).toBe(201);
    expect(gz.json()).toMatchObject({ accepted: 2 });

    const valid = { eventType: 'COMPLETE', eventTime: new Date().toISOString(), producer: PRODUCERS.airflow, schemaURL: SCHEMA_URL, run: { runId: randomUUID() }, job: { namespace: 'x', name: 'y' } };
    const old = { ...valid, run: { runId: randomUUID() }, eventTime: new Date(Date.now() - 40 * 24 * HOUR).toISOString() };
    const noRunId = { ...valid, run: {} };
    const mixed = await post([valid, old, noRunId, 'nonsense']);
    expect(mixed.status).toBe(201);
    expect(mixed.body).toMatchObject({ accepted: 1, rejected: 3 });
    expect(mixed.body.errors.join('\n')).toMatch(/older than 30 days/);
    expect(mixed.body.errors.join('\n')).toMatch(/runId/);

    const allBad = await post(noRunId);
    expect(allBad.status).toBe(400);
    expect(allBad.body.error).toMatch(/runId/);
    expect((await post([])).status).toBe(400);
    const notJson = await h.send('POST', '/api/v1/lineage', 'not json', { headers: { 'content-type': 'application/json' } });
    expect(notJson.statusCode).toBe(400);
  });

  it('lists the producers on the setup page', async () => {
    const setup = await h.api<Json>('GET', '/data/setup');
    expect(setup.lineageUrl).toBe('http://opsvorn.test/api/v1/lineage');
    expect(setup.ingestKeys).toBeGreaterThanOrEqual(1);
    expect(setup.producers.map((p: Json) => p.integration)).toEqual(expect.arrayContaining(['airflow', 'dbt', 'spark', 'dagster']));
  });
});
