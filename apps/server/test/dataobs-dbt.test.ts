import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataIssue, DataJobRow, DataRunDetail, DatasetDetail } from '../src/shared/dataobs';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const NS = 'postgres://warehouse.acme.internal:5432';
let h: Harness;
beforeAll(async () => {
  h = await bootIntake();
});
afterAll(async () => {
  await h?.close();
});

const iso = (ms: number) => new Date(ms).toISOString();

/** Subsets of real dbt 1.8 artifacts (`dbt build` of jaffle_shop). */
function artifacts(opts: { generatedAt?: number; fctError?: boolean; invocationId?: string } = {}) {
  const end = opts.generatedAt ?? Date.now() - 10 * 60_000;
  const invocationId = opts.invocationId ?? randomUUID();
  let clock = end - 60_000;
  const timing = (secs: number) => {
    const s = clock;
    clock += secs * 1000;
    return [
      { name: 'compile', started_at: iso(s), completed_at: iso(s + 100) },
      { name: 'execute', started_at: iso(s + 100), completed_at: iso(s + secs * 1000) },
    ];
  };
  const result = (unique_id: string, status: string, secs: number, extra: Json = {}) => ({
    status,
    timing: status === 'skipped' ? [] : timing(secs),
    thread_id: 'Thread-1 (worker)',
    execution_time: secs,
    adapter_response: {},
    message: null,
    failures: null,
    unique_id,
    compiled: true,
    ...extra,
  });
  const runResults = {
    metadata: { dbt_schema_version: 'https://schemas.getdbt.com/dbt/run-results/v6.json', dbt_version: '1.8.7', generated_at: iso(end), invocation_id: invocationId, env: {} },
    results: [
      result('model.jaffle_shop.stg_orders', 'success', 4, {
        adapter_response: { _message: 'SELECT 1180', code: 'SELECT', rows_affected: 1180 },
        message: 'SELECT 1180',
        relation_name: '"analytics"."staging"."stg_orders"',
      }),
      result('test.jaffle_shop.not_null_stg_orders_order_id.e53a4fee8d', 'pass', 1, { failures: 0, message: null }),
      result('test.jaffle_shop.unique_stg_orders_order_id.1e8d1c2ab4', 'fail', 1, { failures: 3, message: 'Got 3 results, configured to fail if != 0' }),
      result('test.jaffle_shop.accepted_values_stg_orders_status__placed__shipped__completed.be6b5b5ec3', 'warn', 1, { failures: 2, message: 'Got 2 results, configured to warn if != 0' }),
      opts.fctError === false
        ? result('model.jaffle_shop.fct_orders', 'success', 6, { adapter_response: { rows_affected: 1180 }, relation_name: '"analytics"."marts"."fct_orders"' })
        : result('model.jaffle_shop.fct_orders', 'error', 2, {
            message: 'Database Error in model fct_orders (models/marts/fct_orders.sql)\n  column "amount" does not exist\n  LINE 12: sum(amount) as amount_usd',
            relation_name: '"analytics"."marts"."fct_orders"',
          }),
      opts.fctError === false
        ? result('model.jaffle_shop.dim_customers', 'success', 3, { adapter_response: { rows_affected: 310 }, relation_name: '"analytics"."marts"."dim_customers"' })
        : result('model.jaffle_shop.dim_customers', 'skipped', 0, { message: 'SKIP relation marts.dim_customers due to ephemeral model error' }),
    ],
    elapsed_time: 14.2,
    args: { which: 'build', select: [], exclude: [] },
  };
  const model = (name: string, schema: string, deps: string[], columns: Record<string, string>, extra: Json = {}) => ({
    resource_type: 'model',
    name,
    database: 'analytics',
    schema,
    alias: name,
    package_name: 'jaffle_shop',
    original_file_path: `models/${schema}/${name}.sql`,
    description: `The ${name} model`,
    config: { materialized: 'table', meta: { owner: 'analytics-eng' } },
    tags: [schema],
    columns: Object.fromEntries(Object.entries(columns).map(([c, t]) => [c, { name: c, data_type: t, description: '' }])),
    depends_on: { macros: [], nodes: deps },
    compiled_code: `select * from ${deps.join(', ')}`,
    ...extra,
  });
  const test = (id: string, testName: string, column: string, severity = 'ERROR') => ({
    resource_type: 'test',
    name: id.split('.')[2],
    package_name: 'jaffle_shop',
    test_metadata: { name: testName, kwargs: { column_name: column, model: "{{ get_where_subquery(ref('stg_orders')) }}" } },
    column_name: column,
    attached_node: 'model.jaffle_shop.stg_orders',
    depends_on: { macros: [`macro.dbt.test_${testName}`], nodes: ['model.jaffle_shop.stg_orders'] },
    config: { severity },
  });
  const manifest = {
    metadata: { dbt_version: '1.8.7', project_name: 'jaffle_shop', adapter_type: 'postgres', invocation_id: invocationId },
    nodes: {
      'model.jaffle_shop.stg_orders': model('stg_orders', 'staging', ['source.jaffle_shop.raw.orders'], { order_id: 'bigint', customer_id: 'bigint', status: 'text', amount: 'numeric' }),
      'model.jaffle_shop.fct_orders': model('fct_orders', 'marts', ['model.jaffle_shop.stg_orders'], { order_id: 'bigint', amount_usd: 'numeric' }),
      'model.jaffle_shop.dim_customers': model('dim_customers', 'marts', ['model.jaffle_shop.fct_orders'], { customer_id: 'bigint', lifetime_value: 'numeric' }),
      'test.jaffle_shop.not_null_stg_orders_order_id.e53a4fee8d': test('test.jaffle_shop.not_null_stg_orders_order_id.e53a4fee8d', 'not_null', 'order_id'),
      'test.jaffle_shop.unique_stg_orders_order_id.1e8d1c2ab4': test('test.jaffle_shop.unique_stg_orders_order_id.1e8d1c2ab4', 'unique', 'order_id'),
      'test.jaffle_shop.accepted_values_stg_orders_status__placed__shipped__completed.be6b5b5ec3': test(
        'test.jaffle_shop.accepted_values_stg_orders_status__placed__shipped__completed.be6b5b5ec3',
        'accepted_values',
        'status',
        'WARN',
      ),
    },
    sources: { 'source.jaffle_shop.raw.orders': { resource_type: 'source', name: 'orders', database: 'analytics', schema: 'raw', identifier: 'orders' } },
  };
  return { invocationId, body: { run_results: runResults, manifest } };
}

const upload = (body: unknown, query = `?namespace=${encodeURIComponent(NS)}`, opts: { key?: string | null; headers?: Record<string, string> } = {}) =>
  h.send('POST', `/api/v1/data/dbt/runs${query}`, body as Json, opts);

const jobByName = async (name: string): Promise<DataJobRow> => {
  const { jobs } = await h.api<{ jobs: DataJobRow[] }>('GET', `/data/jobs?q=${encodeURIComponent(name)}`);
  const job = jobs.find((j) => j.name === name);
  if (!job) throw new Error(`job ${name} not found`);
  return job;
};

const dataset = async (name: string) => {
  const { datasets } = await h.api<{ datasets: Array<{ id: string; name: string }> }>('GET', `/data/datasets?q=${encodeURIComponent(name)}`);
  const d = datasets.find((x) => x.name === name)!;
  return h.api<DatasetDetail>('GET', `/data/datasets/${d.id}`);
};

describe('dbt artifacts', () => {
  it('turns run_results + manifest into runs, lineage and test assertions, and pages on failed tests', async () => {
    // A dbt test monitor on every dataset, paging a service.
    const service = await h.api<{ id: string }>('POST', '/services', { name: 'Analytics engineering' });
    await h.api('POST', '/data/monitors', {
      name: 'dbt tests',
      type: 'dbt_test',
      target: { kind: 'dataset', ids: [], pattern: '' },
      config: {},
      severity: 'high',
      serviceId: service.id,
    });

    const { invocationId, body } = artifacts();
    const res = await upload(body);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ invocationId, job: 'jaffle_shop', runs: 3, tests: 3, failures: 2, rejected: 0 });

    const pipeline = await jobByName('jaffle_shop');
    expect(pipeline).toMatchObject({ integration: 'dbt', namespace: 'dbt', childCount: 3, lastState: 'failed' });
    const run = await h.api<DataRunDetail>('GET', `/data/runs/${invocationId}`);
    expect(run.run.state).toBe('failed');
    expect(run.run.errorMessage).toBe('1 node failed: fct_orders; 1 test failed: unique_stg_orders_order_id');
    expect(Object.fromEntries(run.gantt.map((g) => [g.label, g.state]))).toEqual({
      stg_orders: 'success',
      fct_orders: 'failed',
      dim_customers: 'aborted',
    });
    const fct = run.gantt.find((g) => g.label === 'fct_orders')!;
    expect(fct.bars[0]!.errorMessage).toContain('column "amount" does not exist');
    expect(run.assertions).toHaveLength(3);

    const model = await jobByName('jaffle_shop.stg_orders');
    expect(model).toMatchObject({ owner: 'analytics-eng', jobType: 'MODEL', parentName: 'jaffle_shop' });
    const detail = await h.api<{ job: { sql: string; sourceCode: Record<string, string> } }>('GET', `/data/jobs/${model.id}`);
    expect(detail.job.sql).toBe('select * from source.jaffle_shop.raw.orders');
    expect(detail.job.sourceCode.path).toBe('models/staging/stg_orders.sql');

    const stg = await dataset('analytics.staging.stg_orders');
    expect(stg.dataset).toMatchObject({ namespace: NS, rowCount: 1180, owner: 'analytics-eng', health: 'failing' });
    expect(stg.fields.map((f) => `${f.name}:${f.type}`)).toEqual(['order_id:BIGINT', 'customer_id:BIGINT', 'status:TEXT', 'amount:NUMERIC']);
    expect(stg.upstream.map((d) => d.name)).toEqual(['analytics.raw.orders']);
    expect(stg.downstream.map((d) => d.name)).toEqual(['analytics.marts.fct_orders']);
    const tests = Object.fromEntries(stg.tests.map((t) => [t.name, [t.latestStatus, t.column]]));
    expect(tests).toEqual({
      'not_null(order_id)': ['pass', 'order_id'],
      'unique(order_id)': ['fail', 'order_id'],
      'accepted_values(status)': ['warn', 'status'],
    });

    // The failing test opened an issue and paged the service.
    const { issues } = await h.api<{ issues: DataIssue[] }>('GET', '/data/issues');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ type: 'dbt_test', entityKind: 'dataset', entityName: `${NS}/analytics.staging.stg_orders`, status: 'open', severity: 'high' });
    expect(issues[0]!.summary).toBe('Test unique(order_id) failed on staging.stg_orders');
    expect(issues[0]!.impact).toMatchObject({ datasets: 2 });
    const alerts = await h.api<{ items: Json[] }>('GET', `/alerts?serviceId=${service.id}`);
    expect(alerts.items).toHaveLength(1);
    expect(alerts.items[0]).toMatchObject({ summary: issues[0]!.summary, status: 'triggered' });
    expect(issues[0]!.alertId).toBe(alerts.items[0]!.id);

    // The same artifacts again are duplicates.
    const again = await upload(body);
    expect(again.json()).toMatchObject({ accepted: 0, rejected: 0 });
    expect(again.json().duplicates).toBeGreaterThan(0);

    // The next invocation passes: the issue and the alert resolve.
    const fixed = artifacts({ fctError: false });
    const results = fixed.body.run_results.results as Json[];
    fixed.body.run_results.results = results.map((r) =>
      String(r.unique_id).startsWith('test.jaffle_shop.unique') ? { ...r, status: 'pass', failures: 0, message: null } : r,
    ) as typeof fixed.body.run_results.results;
    const ok = await upload(gzipSync(JSON.stringify(fixed.body)), `?namespace=${encodeURIComponent(NS)}`, { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' } });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ failures: 0 });
    expect((await jobByName('jaffle_shop')).lastState).toBe('success');
    expect((await h.api<{ issues: DataIssue[] }>('GET', '/data/issues')).issues).toHaveLength(0);
    const resolved = await h.api<{ items: Json[] }>('GET', `/alerts?serviceId=${service.id}&status=resolved`);
    expect(resolved.items).toHaveLength(1);
  });

  it('rejects unusable uploads and requires an ingest key', async () => {
    const { body } = artifacts();
    expect((await upload(body, '', { key: null })).statusCode).toBe(401);
    const missing = await upload({ manifest: body.manifest });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatch(/run_results is required/);
    const old = artifacts({ generatedAt: Date.now() - 40 * 86_400_000 });
    const stale = await upload(old.body);
    expect(stale.statusCode).toBe(400);
    expect(stale.json().error).toMatch(/older than 30 days/);
    const noInvocation = await upload({ run_results: { results: [] } });
    expect(noInvocation.statusCode).toBe(400);
    expect(noInvocation.json().error).toMatch(/invocation_id/);
  });

  it('works without a manifest and honours the job and schedule parameters', async () => {
    const { invocationId, body } = artifacts({ fctError: false });
    const res = await upload({ run_results: body.run_results }, `?job=nightly_dbt&jobNamespace=analytics&schedule=${encodeURIComponent('0 3 * * *')}`);
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ invocationId, job: 'nightly_dbt', runs: 3, tests: 3, failures: 1 });
    // The failing test fails the invocation even though, without a manifest, it cannot be attached to a table.
    const job = await jobByName('nightly_dbt');
    expect(job).toMatchObject({ namespace: 'analytics', schedule: '0 3 * * *', lastState: 'failed' });
    // Without a manifest the tables come from relation_name.
    const { datasets } = await h.api<{ datasets: Array<{ namespace: string; name: string }> }>('GET', '/data/datasets?q=dim_customers');
    expect(datasets.map((d) => `${d.namespace}/${d.name}`)).toContain('postgres://dbt/analytics.marts.dim_customers');
  });
});
