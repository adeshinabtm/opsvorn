// The AWS API: setup info and the public template downloads, the role setup of an account, the
// activity page (and the cleanup of deleted accounts' poll state), and the namespace and Lambda
// summaries over data delivered through Firehose into the real metrics store.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetting } from '../src/engine/context';
import {
  AWS_POLLING_ACTIONS,
  type AwsActivityResponse,
  type AwsLambdaResponse,
  type AwsLambdaRow,
  type AwsNamespacesResponse,
  type AwsRoleSetup,
  type AwsSetupInfo,
  awsMetricName,
  lambdaInvocationCost,
} from '../src/shared/aws';
import type { MetricQueryResult } from '../src/shared/metrics';
import { resetServerCredentials } from '../src/telemetry/aws/credentials';
import type { Organization } from '../src/shared/hosting';
import { setAwsDeps } from '../src/telemetry/aws/provider';
import { resetAwsSessions } from '../src/telemetry/aws/session';
import { AWS_TEMPLATES, awsTemplate } from '../src/telemetry/aws/templates';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { fakeAws } from './fixtures/aws/fake-aws';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const ACCOUNT = '111122223333';
const PRINCIPAL = 'arn:aws:iam::999988887777:role/opsvorn-server';
const MIN = 60_000;

let h: Harness;
let viewer: string;
let responder: string;
const savedPrincipal = process.env.OPSVORN_AWS_PRINCIPAL_ARN;

beforeAll(async () => {
  process.env.OPSVORN_AWS_PRINCIPAL_ARN = PRINCIPAL;
  h = await bootIntake();
  viewer = (await h.addUser('Vera', 'viewer')).cookie;
  responder = (await h.addUser('Remy', 'responder')).cookie;
});

afterAll(async () => {
  setAwsDeps({});
  resetAwsSessions();
  resetServerCredentials();
  await h?.close();
  if (savedPrincipal === undefined) delete process.env.OPSVORN_AWS_PRINCIPAL_ARN;
  else process.env.OPSVORN_AWS_PRINCIPAL_ARN = savedPrincipal;
});

const createAccount = (body: Json) => h.api('POST', '/cloud/accounts', { provider: 'aws', name: `AWS ${Math.random().toString(36).slice(2, 8)}`, ...body });

describe('setup', () => {
  it('tells the wizard where AWS sends data and which files it can download', async () => {
    const info = await h.api<AwsSetupInfo>('GET', '/aws/setup', undefined, viewer);
    expect(info).toMatchObject({
      baseUrl: 'http://opsvorn.test',
      firehoseUrl: 'http://opsvorn.test/aws/firehose',
      eventsUrl: 'http://opsvorn.test/aws/events',
      principalArn: PRINCIPAL,
    });
    expect(info.files.map((f) => f.name)).toEqual(AWS_TEMPLATES.map((t) => t.name));
    expect(info.files.map((f) => f.name)).toEqual(expect.arrayContaining(['opsvorn-aws.yaml', 'opsvorn-aws-setup.sh', 'terraform/main.tf', 'terraform/variables.tf']));
    for (const f of info.files) {
      expect(f.available, f.name).toBe(true);
      expect(f.url.startsWith('http://opsvorn.test/api/v1/aws/'), f.url).toBe(true);
    }
  });

  it('serves every file without a session, as stored in deploy/aws', async () => {
    const info = await h.api<AwsSetupInfo>('GET', '/aws/setup');
    for (const f of info.files) {
      const res = await h.opsvorn.app.inject({ method: 'GET', url: f.url.slice('http://opsvorn.test'.length) });
      expect(res.statusCode, f.name).toBe(200);
      const t = awsTemplate(AWS_TEMPLATES.find((x) => x.name === f.name)!.route)!;
      expect(res.body, f.name).toBe(t.body);
      expect(res.headers['content-type']).toBe(t.template.contentType);
      expect(res.headers['content-disposition']).toBe(`inline; filename="${f.name.split('/').pop()}"`);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-cache');
    }
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/aws/cloudformation.yaml' })).body).toContain('AWSTemplateFormatVersion');
  });

  it('answers 404 for files it does not have', async () => {
    for (const file of ['nope.tf', 'MAIN.tf', 'main.tf.bak', '..%2Fopsvorn-aws.yaml', '.tf']) {
      const res = await h.opsvorn.app.inject({ method: 'GET', url: `/api/v1/aws/terraform/${file}` });
      expect(res.statusCode, file).toBe(404);
    }
  });
});

describe('role setup', () => {
  it('gives each account its own external id and the policies of its role', async () => {
    const a = await createAccount({ enabled: false, config: { regions: ['us-east-1'] } });
    const b = await createAccount({ enabled: false, config: { regions: ['eu-west-1'] } });
    const setupA = await h.api<AwsRoleSetup>('GET', `/aws/accounts/${a.id}/role-setup`);
    const setupB = await h.api<AwsRoleSetup>('GET', `/aws/accounts/${b.id}/role-setup`);
    expect(setupA.externalId).toMatch(/^opsvorn-[0-9a-f]{32}$/);
    expect(setupB.externalId).toMatch(/^opsvorn-[0-9a-f]{32}$/);
    expect(setupB.externalId).not.toBe(setupA.externalId);
    // stable: the role created with it keeps working
    expect((await h.api<AwsRoleSetup>('GET', `/aws/accounts/${a.id}/role-setup`)).externalId).toBe(setupA.externalId);
    expect(setupA.principalArn).toBe(PRINCIPAL);

    const trust = JSON.parse(setupA.trustPolicy);
    expect(trust.Statement).toEqual([
      { Effect: 'Allow', Principal: { AWS: PRINCIPAL }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'sts:ExternalId': setupA.externalId } } },
    ]);
    expect(JSON.parse(setupA.permissionsPolicy).Statement[0]).toMatchObject({ Effect: 'Allow', Action: [...AWS_POLLING_ACTIONS], Resource: '*' });
  });

  it('uses the external id an account is configured with', async () => {
    const a = await createAccount({ enabled: false, config: { regions: ['us-east-1'], roleExternalId: 'acme-prod-2024' } });
    const setup = await h.api<AwsRoleSetup>('GET', `/aws/accounts/${a.id}/role-setup`);
    expect(setup.externalId).toBe('acme-prod-2024');
    expect(JSON.parse(setup.trustPolicy).Statement[0].Condition.StringEquals['sts:ExternalId']).toBe('acme-prod-2024');
  });

  it('gives a hosted organization one external id it cannot choose', async () => {
    const a = await createAccount({ enabled: false, config: { regions: ['us-east-1'], roleExternalId: 'another-organization' } });
    h.opsvorn.ctx.config.organization = { slug: 'acme' } as Organization;
    try {
      const { externalId } = await h.api<AwsSetupInfo>('GET', '/aws/setup');
      expect(externalId).toMatch(/^opsvorn-[0-9a-f]{32}$/);
      expect((await h.api<AwsRoleSetup>('GET', `/aws/accounts/${a.id}/role-setup`)).externalId).toBe(externalId);
    } finally {
      delete h.opsvorn.ctx.config.organization;
    }
  });

  it('is for admins, and only for AWS accounts that exist', async () => {
    const a = await createAccount({ enabled: false, config: { regions: ['us-east-1'] } });
    expect((await h.apiRaw('GET', `/aws/accounts/${a.id}/role-setup`, undefined, viewer)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', `/aws/accounts/${a.id}/role-setup`, undefined, responder)).statusCode).toBe(403);
    const missing = await h.apiRaw('GET', '/aws/accounts/00000000-0000-4000-8000-000000000000/role-setup');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toMatch(/AWS account/);
  });
});

describe('activity', () => {
  const KEY = 'AKIAFAKEAPITEST00001';
  const SECRET = 'fakeSecretAccessKey/apitest000000000001';
  const aws = fakeAws({
    account: '444455556666',
    keys: { [KEY]: SECRET },
    regions: { 'us-east-1': { instances: [{ id: 'i-0api', type: 't4g.small', az: 'us-east-1a' }] } },
  });

  it("lists each account's last poll and forgets the poll of an account once it is deleted", async () => {
    setAwsDeps({ fetch: aws.fetch, env: { env: {}, fetch: aws.fetch, readFile: async () => Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })), homeDir: '/nonexistent' } });
    const a = await createAccount({ config: { regions: ['us-east-1'], pollMetrics: false }, secrets: { accessKeyId: KEY, secretAccessKey: SECRET } });
    const { result } = await h.api('POST', `/cloud/accounts/${a.id}/poll`);
    expect(result).toMatchObject({ ok: true, message: '1 running EC2 instance in 1 region' });

    const before = await h.api<AwsActivityResponse>('GET', '/aws/activity', undefined, viewer);
    const summary = before.polls.find((p) => p.cloudAccountId === a.id);
    expect(summary).toMatchObject({ awsAccountId: '444455556666', arn: 'arn:aws:iam::444455556666:user/opsvorn', regions: [{ region: 'us-east-1', metrics: 0, instances: 1 }] });
    expect(await getSetting(h.opsvorn.ctx.db, `aws.poll.${a.id}`, null)).not.toBeNull();

    await h.api('DELETE', `/cloud/accounts/${a.id}`);
    const after = await h.api<AwsActivityResponse>('GET', '/aws/activity', undefined, viewer);
    expect(after.polls.find((p) => p.cloudAccountId === a.id)).toBeUndefined();
    expect(await getSetting(h.opsvorn.ctx.db, `aws.poll.${a.id}`, null)).toBeNull();
  });
});

// ---------------------------------------------------------------- data through Firehose

const STREAM_ARN = `arn:aws:firehose:us-east-1:${ACCOUNT}:deliverystream/opsvorn-telemetry`;
let seq = 0;

function deliver(records: Array<Buffer | string>) {
  const requestId = `api-${++seq}`;
  const body = JSON.stringify({ requestId, timestamp: Date.now(), records: records.map((r) => ({ data: Buffer.from(r).toString('base64') })) });
  return h.send('POST', '/aws/firehose', body, {
    key: null,
    headers: {
      'content-type': 'application/json',
      'x-amz-firehose-protocol-version': '1.0',
      'x-amz-firehose-request-id': requestId,
      'x-amz-firehose-source-arn': STREAM_ARN,
      'x-amz-firehose-access-key': h.key,
    },
  });
}

/** One metric stream datapoint in the JSON output format. */
function datum(namespace: string, metric: string, dimensions: Record<string, string>, value: Record<string, number>, timestamp: number, unit = 'None'): string {
  return JSON.stringify({ metric_stream_name: 'opsvorn', account_id: ACCOUNT, region: 'us-east-1', namespace, metric_name: metric, dimensions, timestamp, value, unit });
}

/** A CloudWatch Logs subscription payload of a Lambda function's log group. */
function lambdaLogs(fn: string, events: Array<[number, string]>): Buffer {
  return gzipSync(
    JSON.stringify({
      messageType: 'DATA_MESSAGE',
      owner: ACCOUNT,
      logGroup: `/aws/lambda/${fn}`,
      logStream: '2024/10/27/[$LATEST]5a1e0c3fd2b84e8fa1c3b2a0e6f7d9c1',
      subscriptionFilters: ['opsvorn'],
      logEvents: events.map(([timestamp, message], i) => ({ id: `3${timestamp}${i}`, timestamp, message })),
    }),
  );
}

describe('namespaces and Lambda functions', () => {
  // two whole minutes, ten minutes ago
  const t0 = Math.floor((Date.now() - 10 * MIN) / MIN) * MIN;
  const t1 = t0 + MIN;
  let roleAccount: string;

  beforeAll(async () => {
    // A role-based account in the streaming AWS account: pushed data marks it as receiving data.
    roleAccount = (await createAccount({ config: { regions: ['us-east-1'], roleArn: `arn:aws:iam::${ACCOUNT}:role/OpsvornReadOnly`, polling: false } })).id;

    const stream = [
      datum('AWS/EC2', 'CPUUtilization', { InstanceId: 'i-0aaa' }, { max: 50, min: 30, sum: 40, count: 1 }, t0, 'Percent'),
      datum('AWS/EC2', 'CPUUtilization', { InstanceId: 'i-0bbb' }, { max: 20, min: 10, sum: 15, count: 1 }, t0, 'Percent'),
      datum('AWS/EC2', 'NetworkIn', { InstanceId: 'i-0aaa' }, { max: 900, min: 100, sum: 5000, count: 10 }, t0, 'Bytes'),
      datum('AWS/Lambda', 'Invocations', { FunctionName: 'search' }, { max: 15, min: 5, sum: 40, count: 4 }, t0, 'Count'),
      datum('AWS/Lambda', 'Invocations', { FunctionName: 'search' }, { max: 12, min: 8, sum: 20, count: 2 }, t1, 'Count'),
      datum('AWS/Lambda', 'Errors', { FunctionName: 'search' }, { max: 2, min: 0, sum: 3, count: 4 }, t0, 'Count'),
      datum('AWS/Lambda', 'Duration', { FunctionName: 'search' }, { max: 300, min: 20, sum: 4000, count: 40, p99: 280 }, t0, 'Milliseconds'),
      datum('AWS/Lambda', 'Duration', { FunctionName: 'search' }, { max: 250, min: 30, sum: 3000, count: 20, p99: 240 }, t1, 'Milliseconds'),
      datum('MyApp/Orders', 'OrdersPlaced', { Market: 'EU' }, { max: 5, min: 3, sum: 12, count: 3, 'p99.9': 5, 'TM(25%:75%)': 4 }, t0, 'Count'),
    ].join('\n');
    expect((await deliver([stream])).statusCode).toBe(200);

    const id1 = '8f5d2a71-0c9e-4b3a-9d1e-2f6b7c8a9e01';
    const id2 = '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9';
    const logs = lambdaLogs('checkout', [
      [t0 + 1000, `START RequestId: ${id1} Version: $LATEST\n`],
      [t0 + 1900, `END RequestId: ${id1}\n`],
      [t0 + 1901, `REPORT RequestId: ${id1}\tDuration: 812.31 ms\tBilled Duration: 813 ms\tMemory Size: 512 MB\tMax Memory Used: 92 MB\tInit Duration: 241.17 ms\t\n`],
      [t1 + 1000, `START RequestId: ${id2} Version: $LATEST\n`],
      [t1 + 1400, `2024-10-27T19:17:45.600Z\t${id2}\tERROR\tInvoke Error \t{"errorType":"CardError","errorMessage":"card declined"}\n`],
      [t1 + 1500, `END RequestId: ${id2}\n`],
      [t1 + 1501, `REPORT RequestId: ${id2}\tDuration: 1500.00 ms\tBilled Duration: 1500 ms\tMemory Size: 512 MB\tMax Memory Used: 101 MB\t\n`],
    ]);
    expect((await deliver([logs])).statusCode).toBe(200);

    // not from AWS: left out of the namespaces
    await writeMetrics(h.opsvorn.ctx, [{ name: 'shop.orders.placed', kind: 'count', timestamp: t0, value: 3, tags: { env: 'prod' } }]);
  });

  it('summarizes the namespaces with data', async () => {
    const res = await h.api<AwsNamespacesResponse>('GET', '/aws/namespaces', undefined, viewer);
    expect(res.to - res.from).toBe(3600_000);
    const byPrefix = new Map(res.namespaces.map((n) => [n.prefix, n]));
    expect([...byPrefix.keys()].sort()).toEqual(['aws.ec2', 'aws.lambda', 'myapp.orders']);
    expect(byPrefix.get('aws.ec2')).toMatchObject({
      namespace: 'AWS/EC2',
      label: 'EC2',
      metrics: 2,
      series: 3,
      resources: 2,
      sample: { query: `avg:${awsMetricName('AWS/EC2', 'CPUUtilization')}{*}`, title: 'CPU utilization' },
    });
    const lambda = byPrefix.get('aws.lambda')!;
    // the CloudWatch metrics of "search" and the enhanced metrics of "checkout"
    expect(lambda).toMatchObject({ namespace: 'AWS/Lambda', label: 'Lambda', resources: 2, sample: { query: `sum:${awsMetricName('AWS/Lambda', 'Invocations')}{*}`, title: 'Invocations' } });
    // the .p99.9 and .tm_25_75 gauges belong to the metric they were computed from
    expect(byPrefix.get('myapp.orders')).toMatchObject({
      namespace: 'myapp.orders',
      metrics: 1,
      series: 3,
      resources: 0,
      sample: { query: `avg:${awsMetricName('MyApp/Orders', 'OrdersPlaced')}{*}` },
    });
    for (const n of res.namespaces) expect(Date.parse(n.lastSeenAt!)).toBeGreaterThanOrEqual(t0);

    // nothing in a window that ended more than AWS_MAX_PAST_MS before the data arrived
    const old = await h.api<AwsNamespacesResponse>('GET', `/aws/namespaces?from=${t0 - 8 * 3600_000}&to=${t0 - 5 * 3600_000}`);
    expect(old.namespaces).toEqual([]);
  });

  it("totals each function's invocations from its REPORT lines, or from CloudWatch", async () => {
    const res = await h.api<AwsLambdaResponse>('GET', '/aws/lambda', undefined, viewer);
    expect(res.truncated).toBe(false);
    const byName = new Map<string, AwsLambdaRow>(res.functions.map((f) => [f.functionName, f]));
    expect(res.functions.map((f) => f.functionName)).toEqual(['search', 'checkout']);

    const search = byName.get('search')!;
    expect(search).toMatchObject({
      region: 'us-east-1',
      awsAccount: ACCOUNT,
      source: 'cloudwatch',
      invocations: 60,
      errors: 3,
      errorRate: 0.05,
      timeouts: null,
      coldStarts: null,
      p95DurationMs: null,
      costUsd: null,
      memorySizeMb: null,
    });
    expect(search.avgDurationMs).toBeCloseTo(7000 / 60, 6);

    const checkout = byName.get('checkout')!;
    expect(checkout).toMatchObject({
      awsAccount: ACCOUNT,
      source: 'enhanced',
      invocations: 2,
      errors: 1,
      errorRate: 0.5,
      timeouts: 0,
      coldStarts: 1,
      memorySizeMb: 512,
    });
    expect(checkout.avgDurationMs).toBeCloseTo((812.31 + 1500) / 2, 6);
    expect(checkout.p95DurationMs).toBeGreaterThan(812);
    expect(checkout.p95DurationMs).toBeLessThan(1500 * 1.02);
    expect(checkout.costUsd).toBeCloseTo(lambdaInvocationCost(813, 512) + lambdaInvocationCost(1500, 512), 12);
  });

  it('reports what each AWS account pushed and marks its accounts as receiving data', async () => {
    const activity = await h.api<AwsActivityResponse>('GET', '/aws/activity', undefined, viewer);
    const pushed = activity.accounts.find((a) => a.awsAccountId === ACCOUNT)!;
    expect(pushed).toMatchObject({ regions: ['us-east-1'], namespaces: ['AWS/EC2', 'AWS/Lambda', 'MyApp/Orders'], lastError: null });
    expect(pushed.metrics.count).toBe(9);
    expect(pushed.logs.count).toBe(7);
    expect(activity.firehose).toMatchObject({ requests: 2, lastError: null });
    await vi.waitFor(async () => expect((await h.api('GET', `/cloud/accounts/${roleAccount}`)).lastDataAt).not.toBeNull());
  });

  it('answers every CloudWatch statistic from the one stored series', async () => {
    const points = async (query: string) => {
      const res = await h.api<MetricQueryResult>('POST', '/metrics/query', { query, from: t0, to: t1 + MIN, step: MIN }, viewer);
      expect(res.series).toHaveLength(1);
      return { points: res.series[0]!.points.filter(([, v]) => v !== null), warnings: res.warnings };
    };
    const fn = '{functionname:search, region:us-east-1, aws_account:111122223333}';
    expect(await points(`avg:aws.lambda.duration${fn}`)).toEqual({ points: [[t0, 100], [t1, 150]], warnings: [] }); // Average
    expect((await points(`sum:aws.lambda.duration${fn}`)).points).toEqual([[t0, 4000], [t1, 3000]]); // Sum
    expect((await points(`min:aws.lambda.duration${fn}`)).points).toEqual([[t0, 20], [t1, 30]]); // Minimum
    expect((await points(`max:aws.lambda.duration${fn}`)).points).toEqual([[t0, 300], [t1, 250]]); // Maximum
    expect((await points(`count:aws.lambda.duration${fn}`)).points).toEqual([[t0, 40], [t1, 20]]); // SampleCount
    expect((await points(`max:aws.lambda.duration.p99${fn}`)).points).toEqual([[t0, 280], [t1, 240]]); // p99
    // A CloudWatch summary has no buckets: percentiles come from the streamed statistics instead.
    expect((await points(`p99:aws.lambda.duration${fn}`)).warnings[0]).toMatch(/only has summaries/);
    // Over two minutes the average weighs each minute by its sample count, as CloudWatch does.
    const u0 = Math.floor((Date.now() - 30 * MIN) / (2 * MIN)) * 2 * MIN;
    const orderValue = (value: Record<string, number>, at: number) => datum('MyApp/Orders', 'OrderValue', { Market: 'EU' }, value, at);
    expect((await deliver([[orderValue({ max: 90, min: 10, sum: 400, count: 10 }, u0), orderValue({ max: 60, min: 20, sum: 100, count: 2 }, u0 + MIN)].join('\n')])).statusCode).toBe(200);
    const two = await h.api<MetricQueryResult>('POST', '/metrics/query', { query: 'avg:myapp.orders.order_value{*}', from: u0, to: u0 + 2 * MIN, step: 2 * MIN }, viewer);
    expect(two.series[0]!.points[0]).toEqual([u0, 500 / 12]);
  });

  it('rejects inverted and overlong time ranges', async () => {
    const now = Date.now();
    for (const path of ['/aws/namespaces', '/aws/lambda']) {
      const inverted = await h.apiRaw('GET', `${path}?from=${now - MIN}&to=${now - 2 * MIN}`);
      expect(inverted.statusCode).toBe(400);
      expect(inverted.json().error).toBe('to must be after from');
      const long = await h.apiRaw('GET', `${path}?from=${now - 40 * 24 * 3600_000}&to=${now}`);
      expect(long.statusCode).toBe(400);
      expect(long.json().error).toBe('The time range is too long (max 31 days)');
    }
  });

  it("keeps a function's few slow invocations in its p95", async () => {
    // Every 5 minutes: seven quick runs and one slow one. 3 of 24 are slow, so the p95 is slow,
    // although the p95 of each 5-minute interval is quick.
    const from = t0 - 30 * MIN;
    const events: Array<[number, string]> = [];
    for (let k = 0; k < 3; k++) {
      for (let j = 0; j < 8; j++) {
        const at = from + k * 5 * MIN + j * 20_000;
        const ms = j === 7 ? 10_000 + k * 100 : 100 + j * 5;
        const id = `0f1e2d3c-4b5a-4968-8776-${String(k * 8 + j).padStart(12, '0')}`;
        events.push(
          [at, `START RequestId: ${id} Version: $LATEST\n`],
          [at + ms, `REPORT RequestId: ${id}\tDuration: ${ms.toFixed(2)} ms\tBilled Duration: ${ms} ms\tMemory Size: 256 MB\tMax Memory Used: 70 MB\t\n`],
        );
      }
    }
    expect((await deliver([lambdaLogs('nightly-sync', events)])).statusCode).toBe(200);

    const res = await h.api<AwsLambdaResponse>('GET', '/aws/lambda', undefined, viewer);
    const sync = res.functions.find((f) => f.functionName === 'nightly-sync')!;
    expect(sync).toMatchObject({ source: 'enhanced', invocations: 24, errors: 0 });
    expect(sync.p95DurationMs).toBe(10_000);
    expect(sync.avgDurationMs!).toBeLessThan(sync.p95DurationMs!);
  });
});
