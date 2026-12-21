import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DataIssue, DataJobRow, DataMonitor, DataMonitorPreview } from '../src/shared/dataobs';
import {
  columnFinding,
  freshnessFinding,
  jobDurationFinding,
  jobFailedFinding,
  jobLateFinding,
  schemaFinding,
  testsFinding,
  volumeFinding,
  type RunLite,
} from '../src/telemetry/dataobs/monitors';
import { criticalPath } from '../src/telemetry/dataobs/queries';
import { PRODUCERS, sampleRunEvents, type SampleRun } from '../src/telemetry/dataobs/sample';
import { errorFingerprint, prevCronTick, robustBand } from '../src/telemetry/dataobs/util';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Tuesday 12 May 2026, 02:45 UTC.
const T0 = Date.UTC(2026, 4, 12, 2, 45);
const at = (hhmm: string, dayOffset = 0) => {
  const [h, m] = hhmm.split(':').map(Number);
  return Date.UTC(2026, 4, 12 + dayOffset, h!, m!);
};

const job = (over: Json = {}) =>
  ({ id: 'j1', name: 'nightly_etl', namespace: 'airflow', integration: 'airflow', owner: 'data-eng', createdAt: new Date(T0 - 10 * DAY), schedule: null, slaMinutes: null, expectedEveryMinutes: null, ...over }) as never;
const run = (over: Partial<RunLite> = {}): RunLite => ({
  id: randomUUID(),
  runId: randomUUID(),
  jobId: 'j1',
  state: 'success',
  startedAt: null,
  endedAt: null,
  durationMs: null,
  attempt: 1,
  errorMessage: null,
  synthetic: false,
  lastEventAt: new Date(T0 - DAY),
  ...over,
});
const done = (startMs: number, durMs: number, state = 'success'): RunLite =>
  run({ state, startedAt: new Date(startMs), endedAt: new Date(startMs + durMs), durationMs: durMs, lastEventAt: new Date(startMs + durMs) });
const dataset = (over: Json = {}) => ({ id: 'd1', namespace: 'postgres://wh:5432', name: 'analytics.marts.fct_orders', owner: '', rowCount: 1000, lastUpdatedAt: new Date(T0 - 2 * HOUR), ...over }) as never;
type Versions = Parameters<typeof volumeFinding>[1];
const version = (rowCount: number | null, ageH = 0, columnMetrics: Versions[number]['columnMetrics'] = {}): Versions[number] => ({ at: new Date(T0 - ageH * HOUR), rowCount, source: 'openlineage', columnMetrics });

describe('job monitors', () => {
  it('job_failed: pages on failures, waits for retries and settling pipelines', () => {
    expect(jobFailedFinding(job(), [], {}, T0).status).toBe('no_data');
    const failed = jobFailedFinding(job(), [done(T0 - HOUR, 10 * MIN, 'failed'), done(T0 - DAY, 10 * MIN)], {}, T0);
    expect(failed).toMatchObject({ status: 'alert', summary: 'Data job nightly_etl failed', count: 1 });
    expect(jobFailedFinding(job(), [done(T0 - HOUR, MIN, 'aborted')], {}, T0).summary).toBe('Data job nightly_etl was aborted');
    expect(jobFailedFinding(job(), [done(T0 - HOUR, 10 * MIN)], {}, T0).status).toBe('ok');
    // Attempt 2 is running: wait for it rather than paging on attempt 1.
    const retrying = [run({ state: 'running', attempt: 2, startedAt: new Date(T0 - MIN) }), done(T0 - 20 * MIN, 10 * MIN, 'failed')];
    expect(jobFailedFinding(job(), retrying, {}, T0).status).toBe('pending');
    // Consecutive failures.
    const twice = [done(T0 - HOUR, MIN, 'failed'), done(T0 - DAY, MIN, 'failed'), done(T0 - 2 * DAY, MIN)];
    expect(jobFailedFinding(job(), twice, { consecutive: 2 }, T0)).toMatchObject({ status: 'alert', summary: 'Data job nightly_etl failed 2 runs in a row', count: 2 });
    expect(jobFailedFinding(job(), twice.slice(0, 1).concat(twice.slice(2)), { consecutive: 2 }, T0).status).toBe('ok');
    // A synthetic pipeline run still receiving child events does not count yet.
    const settling = { ...done(T0 - 3 * MIN, MIN, 'failed'), synthetic: true, lastEventAt: new Date(T0 - MIN) };
    expect(jobFailedFinding(job(), [settling, done(T0 - DAY, MIN)], {}, T0).status).toBe('ok');
    expect(jobFailedFinding(job(), [{ ...settling, lastEventAt: new Date(T0 - 6 * MIN) }], {}, T0).status).toBe('alert');
  });

  it('job_late: cron schedules with grace, time zones, SLAs and fixed intervals', () => {
    const daily = job({ schedule: '0 2 * * *' });
    const yesterday = done(at('02:00', -1), 20 * MIN);
    const late = jobLateFinding(daily, [yesterday], {}, T0);
    expect(late).toMatchObject({ status: 'alert', summary: 'Data job nightly_etl is late' });
    expect(late.details).toContain('Expected a run at 2026-05-12T02:00:00.000Z');
    expect(jobLateFinding(daily, [done(at('02:00') + 30_000, 20 * MIN), yesterday], {}, T0).status).toBe('ok');
    // Inside the grace period the previous tick is the one that counts.
    expect(jobLateFinding(daily, [yesterday], {}, at('02:20')).status).toBe('ok');
    expect(jobLateFinding(daily, [yesterday], { graceMinutes: 10 }, at('02:20')).status).toBe('alert');
    // A job first seen after the tick is not late for it.
    expect(jobLateFinding(job({ schedule: '0 2 * * *', createdAt: new Date(at('02:10')) }), [], {}, T0).status).toBe('ok');
    // Monitor cron and time zone override the job schedule: 02:00 New York is 06:00 UTC in May.
    const ny = jobLateFinding(daily, [yesterday], { cron: '0 2 * * *', timezone: 'America/New_York' }, at('06:45'));
    expect(ny.details).toContain('Expected a run at 2026-05-12T06:00:00.000Z');
    // SLA: the 02:00 run must finish within an hour.
    const running = run({ state: 'running', startedAt: new Date(at('02:00') + 30_000) });
    const sla = jobLateFinding(daily, [running, yesterday], { slaMinutes: 60 }, at('03:30'));
    expect(sla).toMatchObject({ status: 'alert', summary: 'Data job nightly_etl missed its 1 h 0 min SLA' });
    expect(jobLateFinding(daily, [done(at('02:00'), 40 * MIN), yesterday], { slaMinutes: 60 }, at('03:30')).status).toBe('ok');
    // Fixed interval without a cron.
    expect(jobLateFinding(job({ expectedEveryMinutes: 60 }), [done(T0 - 2 * HOUR, MIN)], {}, T0).status).toBe('alert');
    expect(jobLateFinding(job({ expectedEveryMinutes: 60 }), [done(T0 - 70 * MIN, MIN)], {}, T0).status).toBe('ok');
    expect(jobLateFinding(job(), [done(T0 - 9 * DAY, MIN)], {}, T0).status).toBe('no_data');
  });

  it('job_duration: robust band over successful runs, including runs still in progress', () => {
    const history = [600, 610, 590, 605, 595, 600].map((s, i) => done(T0 - (i + 2) * DAY, s * 1000));
    const slow = jobDurationFinding(job(), [done(T0 - HOUR, 25 * MIN), ...history], {}, T0);
    expect(slow).toMatchObject({ status: 'alert', summary: 'Data job nightly_etl took 25 min 0 s, much longer than usual' });
    expect(slow.details).toContain('usually 10 min 0 s');
    expect(jobDurationFinding(job(), [done(T0 - HOUR, 10.5 * MIN), ...history], {}, T0).status).toBe('ok');
    expect(jobDurationFinding(job(), [done(T0 - HOUR, 2 * MIN), ...history], {}, T0).status).toBe('ok');
    expect(jobDurationFinding(job(), [done(T0 - HOUR, 2 * MIN), ...history], { direction: 'below' }, T0).summary).toBe(
      'Data job nightly_etl finished in 2 min 0 s, much faster than usual',
    );
    const runningLong = run({ state: 'running', startedAt: new Date(T0 - 30 * MIN) });
    expect(jobDurationFinding(job(), [runningLong, ...history], {}, T0).summary).toBe('Data job nightly_etl is running much longer than usual');
    expect(jobDurationFinding(job(), [{ ...runningLong, startedAt: new Date(T0 - 5 * MIN) }, ...history], {}, T0).status).toBe('pending');
    expect(jobDurationFinding(job(), [done(T0 - HOUR, 25 * MIN), ...history.slice(0, 3)], {}, T0).status).toBe('no_data');
  });
});

describe('dataset monitors', () => {
  it('freshness', () => {
    const stale = freshnessFinding(dataset({ lastUpdatedAt: new Date(T0 - 30 * HOUR) }), { maxHours: 24 }, T0);
    expect(stale).toMatchObject({ status: 'alert', summary: 'marts.fct_orders has not been updated for 30 h 0 min' });
    expect(freshnessFinding(dataset(), { maxHours: 24 }, T0).status).toBe('ok');
    expect(freshnessFinding(dataset(), { maxHours: 1 }, T0).status).toBe('alert');
    expect(freshnessFinding(dataset({ lastUpdatedAt: null }), {}, T0).status).toBe('no_data');
  });

  it('volume: absolute limits and the learned band', () => {
    const normal = [1000, 1010, 990, 1005, 995, 1000, 1002, 998].map((n, i) => version(n, (i + 1) * 24));
    expect(volumeFinding(dataset(), [version(100), ...normal], {})).toMatchObject({ status: 'alert', summary: 'marts.fct_orders: 100 rows written, far below normal' });
    expect(volumeFinding(dataset(), [version(1040), ...normal], {}).status).toBe('ok');
    expect(volumeFinding(dataset(), [version(5000), ...normal], { direction: 'below' }).status).toBe('ok');
    expect(volumeFinding(dataset(), [version(100)], { minRows: 500 }).summary).toBe('marts.fct_orders: 100 rows written, below the minimum of 500');
    expect(volumeFinding(dataset(), [version(1000)], { minRows: 500 }).status).toBe('ok');
    expect(volumeFinding(dataset(), [version(100)], {}).status).toBe('no_data');
    expect(volumeFinding(dataset(), [], {}).status).toBe('no_data');
  });

  it('schema_change: breaking by default, additive on request', () => {
    const change = (breaking: boolean) =>
      ({
        id: 1,
        datasetId: 'd1',
        at: new Date(T0 - HOUR),
        runId: null,
        jobId: null,
        fromVersion: 1,
        toVersion: 2,
        added: breaking ? [] : [{ name: 'channel', type: 'TEXT' }],
        removed: breaking ? [{ name: 'currency', type: 'TEXT' }] : [],
        retyped: [],
        breaking,
        fields: [],
        source: 'openlineage',
      }) as never;
    const b = schemaFinding(dataset(), [change(true)], {}, 'high');
    expect(b).toMatchObject({ status: 'alert', severity: 'high', summary: 'Breaking schema change on marts.fct_orders' });
    expect(b.details).toContain('currency');
    expect(schemaFinding(dataset(), [change(false)], {}, 'high').status).toBe('ok');
    expect(schemaFinding(dataset(), [change(false)], { includeAdditive: true }, 'high')).toMatchObject({ status: 'alert', severity: 'info', summary: 'Schema change on marts.fct_orders' });
  });

  it('dbt_test: the latest result of each test decides', () => {
    const a = (name: string, status: string, column: string | null = 'order_id') => ({ name, status, column, failures: status === 'pass' ? 0 : 3, message: '' }) as never;
    expect(testsFinding(dataset(), [a('unique(order_id)', 'fail'), a('unique(order_id)', 'pass')], {})).toMatchObject({
      status: 'alert',
      summary: 'Test unique(order_id) failed on marts.fct_orders',
    });
    expect(testsFinding(dataset(), [a('unique(order_id)', 'pass'), a('unique(order_id)', 'fail')], {}).status).toBe('ok');
    expect(testsFinding(dataset(), [a('accepted_values(status)', 'warn', 'status')], {}).status).toBe('ok');
    expect(testsFinding(dataset(), [a('accepted_values(status)', 'warn', 'status')], { includeWarnings: true })).toMatchObject({
      status: 'alert',
      summary: 'Test accepted_values(status) warned on marts.fct_orders',
    });
    expect(testsFinding(dataset(), [a('unique(order_id)', 'fail'), a('not_null(id)', 'error', 'id')], {}).summary).toBe('2 tests failing on marts.fct_orders');
    expect(testsFinding(dataset(), [a('unique(order_id)', 'fail')], { testPattern: 'not_null*' }).status).toBe('no_data');
  });

  it('column_threshold: null rate and uniqueness as percentages', () => {
    const metrics = { email: { nullCount: 50, count: 1000 }, id: { nullCount: 0, distinctCount: 990, count: 1000 } };
    const v = [version(1000, 0, metrics)];
    expect(columnFinding(dataset(), v, { metric: 'null_rate', op: '>', threshold: 1 })).toMatchObject({ status: 'alert', summary: 'null rate of marts.fct_orders.email is 5% (> 1)', count: 1 });
    expect(columnFinding(dataset(), v, { metric: 'null_rate', op: '>', threshold: 1, column: 'ID' }).status).toBe('ok');
    expect(columnFinding(dataset(), v, { metric: 'uniqueness', op: '<', threshold: 100, column: 'id' }).summary).toBe('uniqueness of marts.fct_orders.id is 99% (< 100)');
    expect(columnFinding(dataset(), v, { metric: 'max', op: '>', threshold: 1 }).status).toBe('no_data');
  });
});

describe('helpers', () => {
  it('critical path follows declared upstream tasks, else the latest finisher', () => {
    const n = (jobId: string, start: number, end: number, upstream: string[] = []) => ({ jobId, names: [jobId], start: start * 1000, end: end * 1000, upstream });
    const nodes: Parameters<typeof criticalPath>[0] = [n('a', 0, 10), n('b', 10, 30, ['a']), n('c', 10, 20, ['a']), n('d', 30, 40)];
    expect(criticalPath(nodes)).toEqual(['a', 'b', 'd']);
    nodes[3] = n('d', 30, 40, ['c']);
    expect(criticalPath(nodes)).toEqual(['a', 'c', 'd']);
    expect(criticalPath([])).toEqual([]);
  });

  it('robust band, error fingerprints and UTC cron ticks', () => {
    expect(robustBand([10, 10, 10, 10], 3)).toEqual({ median: 10, lower: 9, upper: 11 });
    expect(robustBand([], 3)).toBeNull();
    expect(errorFingerprint('Task failed: row 1234 in /data/in/part-0001.csv')).toBe(errorFingerprint('Task failed: row 99 in /data/in/part-0042.csv'));
    expect(errorFingerprint('Task failed: row 1')).not.toBe(errorFingerprint('Connection refused'));
    expect(prevCronTick('0 2 * * *', new Date(T0))!.toISOString()).toBe('2026-05-12T02:00:00.000Z');
    expect(prevCronTick('0 2 * * *', new Date(at('02:00')))!.toISOString()).toBe('2026-05-12T02:00:00.000Z');
    expect(prevCronTick('0 2 * * *', new Date(at('01:59')))!.toISOString()).toBe('2026-05-11T02:00:00.000Z');
  });
});

describe('monitors end to end', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => {
    await h?.close();
  });

  const WH = 'postgres://warehouse:5432';
  const dagRun = async (start: number, fail: boolean) => {
    const runId = randomUUID();
    const parent = { runId, namespace: 'airflow-prod', name: 'nightly_etl' };
    const runs: SampleRun[] = [
      {
        producer: PRODUCERS.airflow,
        namespace: 'airflow-prod',
        name: 'nightly_etl',
        runId,
        start,
        end: start + 20 * MIN,
        dag: { schedule: '0 2 * * *', owner: 'data-eng' },
        error: fail ? 'Task load failed' : undefined,
      },
      {
        producer: PRODUCERS.airflow,
        namespace: 'airflow-prod',
        name: 'nightly_etl.extract',
        start: start + MIN,
        end: start + 5 * MIN,
        parent,
        outputs: [{ namespace: WH, name: 'analytics.raw.events', rows: 5000, fields: [['id', 'bigint'], ['payload', 'text']] }],
      },
      {
        producer: PRODUCERS.airflow,
        namespace: 'airflow-prod',
        name: 'nightly_etl.load',
        start: start + 6 * MIN,
        end: start + 19 * MIN,
        parent,
        upstream: ['extract'],
        inputs: [{ namespace: WH, name: 'analytics.raw.events' }],
        outputs: [{ namespace: WH, name: 'analytics.marts.events_daily', rows: 300 }],
        error: fail ? 'psycopg2.OperationalError: could not connect to server' : undefined,
      },
    ];
    const res = await h.send('POST', '/api/v1/lineage', runs.flatMap(sampleRunEvents));
    expect(res.statusCode).toBe(201);
    return runId;
  };

  it('a failed pipeline opens an issue with impact, pages the service and resolves on the next success', async () => {
    const service = await h.api<{ id: string }>('POST', '/services', { name: 'Data platform' });
    const { monitor } = await h.api<{ monitor: DataMonitor }>('POST', '/data/monitors', {
      name: 'Airflow pipelines failed',
      type: 'job_failed',
      target: { kind: 'job', topLevelOnly: true, integration: 'airflow' },
      severity: 'critical',
      serviceId: service.id,
    });
    expect(monitor).toMatchObject({ state: 'no_data', serviceName: 'Data platform', enabled: true });

    const failedRun = await dagRun(Date.now() - 3 * HOUR, true);
    const { issues } = await h.api<{ issues: DataIssue[] }>('GET', '/data/issues');
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ type: 'job_failed', entityKind: 'job', entityName: 'nightly_etl', severity: 'critical', summary: 'Data job nightly_etl failed', status: 'open' });
    expect(issue.details).toContain('Task load failed');
    expect(issue.impact!.datasets).toBeGreaterThanOrEqual(2);
    expect(issue.impact!.owners).toContain('data-eng');
    const alerts = await h.api<{ items: Json[] }>('GET', `/alerts?serviceId=${service.id}`);
    expect(alerts.items).toHaveLength(1);
    expect(alerts.items[0]).toMatchObject({ summary: 'Data job nightly_etl failed', status: 'triggered', severity: 'critical', source: 'dataobs' });
    expect(issue.alertId).toBe(alerts.items[0]!.id);
    expect(issue.alertStatus).toBe('triggered');

    const detail = await h.api<{ monitor: DataMonitor; issues: DataIssue[] }>('GET', `/data/monitors/${monitor.id}`);
    expect(detail.monitor).toMatchObject({ state: 'alert', openIssues: 1, stateReason: 'Data job nightly_etl failed' });
    const job = await h.api<{ issues: DataIssue[]; monitors: DataMonitor[] }>('GET', `/data/jobs/${issue.entityId}`);
    expect(job.issues.map((i) => i.id)).toEqual([issue.id]);
    expect(job.monitors.map((m) => m.id)).toEqual([monitor.id]);
    expect((await h.api<{ run: { state: string } }>('GET', `/data/runs/${failedRun}`)).run.state).toBe('failed');

    // Re-evaluating keeps the single issue.
    expect(await h.api('POST', `/data/monitors/${monitor.id}/evaluate`)).toMatchObject({ opened: 0, resolved: 0 });

    await dagRun(Date.now() - HOUR, false);
    expect((await h.api<{ issues: DataIssue[] }>('GET', '/data/issues')).issues).toHaveLength(0);
    const closed = await h.api<{ issues: DataIssue[] }>('GET', `/data/issues?status=resolved&monitorId=${monitor.id}`);
    expect(closed.issues).toHaveLength(1);
    expect(closed.issues[0]!.resolvedAt).toBeTruthy();
    const resolved = await h.api<{ items: Json[] }>('GET', `/alerts?serviceId=${service.id}&status=resolved`);
    expect(resolved.items.map((a) => a.id)).toEqual([issue.alertId]);
    expect((await h.api<{ monitor: DataMonitor }>('GET', `/data/monitors/${monitor.id}`)).monitor.state).toBe('ok');
  });

  it('preview, freshness issues, disabling and late jobs via job settings', async () => {
    const freshness = { name: 'Events fresh', type: 'freshness', target: { kind: 'dataset', pattern: '*events_daily' }, config: { maxHours: 0.5 } };
    const preview = await h.api<DataMonitorPreview>('POST', '/data/monitors/preview', freshness);
    expect(preview).toMatchObject({ matched: 1, alerting: 1 });
    expect(preview.results[0]).toMatchObject({ kind: 'dataset', name: 'postgres://warehouse:5432/analytics.marts.events_daily', status: 'alert' });
    expect(preview.results[0]!.summary).toMatch(/^marts\.events_daily has not been updated for /);
    // Nothing was opened by the preview.
    expect((await h.api<{ issues: DataIssue[] }>('GET', '/data/issues')).issues).toHaveLength(0);

    const { monitor } = await h.api<{ monitor: DataMonitor }>('POST', '/data/monitors', freshness);
    expect(monitor).toMatchObject({ state: 'alert', openIssues: 1 });
    expect(await h.api('POST', `/data/monitors/${monitor.id}/evaluate`)).toMatchObject({ opened: 0 });
    // Loosening the rule resolves the issue.
    const updated = await h.api<{ monitor: DataMonitor }>('PUT', `/data/monitors/${monitor.id}`, { ...freshness, config: { maxHours: 24 } });
    expect(updated.monitor).toMatchObject({ state: 'ok', openIssues: 0 });
    await h.api('PATCH', `/data/monitors/${monitor.id}`, { enabled: false });
    expect((await h.apiRaw('POST', `/data/monitors/${monitor.id}/evaluate`)).statusCode).toBe(400);

    // Bad monitor definitions.
    const bad = async (body: Json) => (await h.apiRaw('POST', '/data/monitors', body)).json().error as string;
    expect(await bad({ ...freshness, target: { kind: 'job' } })).toMatch(/freshness monitors target datasets/i);
    expect(await bad({ name: 'x', type: 'job_late', target: { kind: 'job' }, config: { cron: 'every day' } })).toMatch(/Invalid cron expression/);
    expect(await bad({ name: 'x', type: 'job_late', target: { kind: 'job' }, config: { timezone: 'Mars/Olympus' } })).toMatch(/Unknown time zone/);
    expect(await bad({ name: 'x', type: 'column_threshold', target: { kind: 'dataset' }, config: {} })).toMatch(/metric, a comparator and a threshold/);
    expect(await bad({ ...freshness, serviceId: randomUUID() })).toMatch(/Unknown service/);

    // A fixed interval set on the job makes it late (its last run started an hour ago).
    const { jobs } = await h.api<{ jobs: DataJobRow[] }>('GET', '/data/jobs?topLevel=true&q=nightly_etl');
    const etl = jobs[0]!;
    const patched = await h.api<{ job: DataJobRow }>('PATCH', `/data/jobs/${etl.id}`, { schedule: null, expectedEveryMinutes: 30 });
    expect(patched.job).toMatchObject({ schedule: null, expectedEveryMinutes: 30 });
    const late = await h.api<{ monitor: DataMonitor }>('POST', '/data/monitors', {
      name: 'Pipelines late',
      type: 'job_late',
      target: { kind: 'job', ids: [etl.id] },
      config: { graceMinutes: 0 },
    });
    expect(late.monitor.state).toBe('alert');
    const { issues } = await h.api<{ issues: DataIssue[] }>('GET', `/data/issues?monitorId=${late.monitor.id}`);
    expect(issues.map((i) => i.summary)).toEqual(['Data job nightly_etl is late']);
    // Producers no longer overwrite the hand-set schedule.
    await dagRun(Date.now() - 50 * MIN, false);
    expect((await h.api<{ job: DataJobRow }>('GET', `/data/jobs/${etl.id}`)).job.schedule).toBeNull();
    // Deleting the monitor resolves its issue.
    expect((await h.apiRaw('DELETE', `/data/monitors/${late.monitor.id}`)).statusCode).toBe(204);
    expect((await h.api<{ issues: DataIssue[] }>('GET', '/data/issues')).issues).toHaveLength(0);
  });
});
