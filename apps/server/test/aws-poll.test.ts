// The AWS account poller against a fake AWS (test/fixtures/aws/fake-aws.ts) that checks every
// SigV4 signature and answers in the services' own formats: credentials and roles, ListMetrics
// paging, GetMetricData batches and windows, late data, metric streams, filters, EC2 inventory,
// resource tags, "Test connection", and the errors people see when something is wrong.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { awsMetricName } from '../src/shared/aws';
import { AwsApiError, AwsClient, describeAwsError } from '../src/telemetry/aws/client';
import { type CredentialEnv, resetServerCredentials, staticCredentials } from '../src/telemetry/aws/credentials';
import { describeInstances, getMetricData, type ListedMetric, listMetrics } from '../src/telemetry/aws/poll';
import { parseTagFilters } from '../src/telemetry/aws/tags';
import { setAwsDeps } from '../src/telemetry/aws/provider';
import { resetAwsSessions } from '../src/telemetry/aws/session';
import { awsState } from '../src/telemetry/aws/state';
import { counter, type FakeAws, type FakeAwsOptions, type FakeAwsServer, type FakeRegion, type FakeSeries, fakeAws, gauge, serveFakeAws } from './fixtures/aws/fake-aws';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const metricSink = vi.hoisted(() => ({ samples: [] as Array<Record<string, any>>, fail: false }));

vi.mock('../src/telemetry/metrics/store', async (orig) => ({
  ...(await orig<object>()),
  ingestMetrics: async (_ctx: unknown, samples: Array<Record<string, any>>) => {
    if (metricSink.fail) throw new Error('metrics store unavailable (test)');
    metricSink.samples.push(...samples);
    return { accepted: samples.length, rejected: 0 };
  },
}));

const ACCOUNT = '111122223333';
const KEY = 'AKIAFAKEPOLLER000001';
const SECRET = 'fakeSecretAccessKey/000000000000000000001';
const USER_ARN = `arn:aws:iam::${ACCOUNT}:user/opsvorn-poller`;
const MIN = 60_000;
const PERIOD = 5 * MIN;
/** End of the first poll's window: the last 5-minute period that closed (and settled for a minute). */
const END = Math.floor((Date.now() - MIN) / PERIOD) * PERIOD;
/** The poller's clock at the first poll: just past END's settling minute, so later polls stay in known periods. */
const T0 = END + MIN + 5_000;
const VOLUMES = 130;

let h: Harness;
let clock = T0;

const noFiles: CredentialEnv['readFile'] = async (p) => {
  throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: 'ENOENT' });
};

/** Routes the provider module's AWS calls to the fake, with an isolated credential environment. */
function connect(fake: FakeAws, env: Record<string, string> = {}): void {
  setAwsDeps({ fetch: fake.fetch, now: () => clock, env: { env, fetch: fake.fetch, readFile: noFiles, homeDir: '/nonexistent' } });
}

interface World {
  /** Extra count added to checkout-api's Invocations of the period END - 5 min (late data). */
  late: { invocations: number };
}

/** Two regions of an AWS account: EC2, EBS, Lambda, SQS, RDS and a custom namespace. */
function world(account = ACCOUNT, w: World = { late: { invocations: 0 } }): Record<string, FakeRegion> {
  const invocations = counter({ perMinute: 120, seed: `${account}inv` });
  const lateInvocations: FakeSeries = (t, p) => {
    const dp = invocations(t, p);
    if (!dp || t !== END - PERIOD || !w.late.invocations) return dp;
    return { ...dp, count: dp.count + w.late.invocations, sum: dp.sum + w.late.invocations };
  };
  const arn = (region: string, rest: string) => `arn:aws:${rest.split(':')[0]}:${region}:${account}:${rest.slice(rest.indexOf(':') + 1)}`;
  return {
    'us-east-1': {
      metrics: [
        { namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: { InstanceId: 'i-0aaa' }, value: gauge({ base: 42, ceiling: 100, seed: 'cpu-a' }) },
        { namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: { InstanceId: 'i-0bbb' }, value: gauge({ base: 12, ceiling: 100, seed: 'cpu-b' }) },
        { namespace: 'AWS/EC2', metricName: 'NetworkIn', dimensions: { InstanceId: 'i-0aaa' } },
        { namespace: 'AWS/EC2', metricName: 'NetworkIn', dimensions: { InstanceId: 'i-0bbb' } },
        { namespace: 'AWS/Lambda', metricName: 'Invocations', dimensions: { FunctionName: 'checkout-api' }, value: lateInvocations },
        { namespace: 'AWS/Lambda', metricName: 'Errors', dimensions: { FunctionName: 'checkout-api' }, value: counter({ perMinute: 3, seed: 'err' }) },
        { namespace: 'AWS/Lambda', metricName: 'Duration', dimensions: { FunctionName: 'checkout-api' }, value: gauge({ base: 180, seed: 'dur' }) },
        { namespace: 'AWS/Lambda', metricName: 'Invocations', dimensions: { FunctionName: 'thumbnailer' } },
        { namespace: 'AWS/SQS', metricName: 'ApproximateNumberOfMessagesVisible', dimensions: { QueueName: 'orders' } },
        { namespace: 'Acme/Shop', metricName: 'Orders', dimensions: { Market: 'EU' } },
        ...Array.from({ length: VOLUMES }, (_, i) => ({
          namespace: 'AWS/EBS',
          metricName: 'VolumeReadOps',
          dimensions: { VolumeId: `vol-${String(i).padStart(4, '0')}` },
          value: counter({ perMinute: 20 + i, seed: `vol${i}` }),
        })),
      ],
      instances: [
        {
          id: 'i-0aaa',
          type: 'm7g.large',
          az: 'us-east-1b',
          architecture: 'arm64',
          privateIp: '10.0.1.20',
          publicIp: '54.12.0.7',
          imageId: 'ami-0aaa1111',
          coreCount: 2,
          threadsPerCore: 1,
          launchTime: '2025-01-15T09:30:00.000Z',
          tags: { Name: 'web-1', env: 'prod', team: 'shop' },
        },
        { id: 'i-0bbb', type: 't3.small', az: 'us-east-1a', privateIp: '10.0.2.30', tags: { env: 'staging' } },
        { id: 'i-0zzz', state: 'stopped', tags: { env: 'prod' } },
      ],
      resources: {
        [arn('us-east-1', 'ec2:instance/i-0aaa')]: { Name: 'web-1', env: 'prod', team: 'shop' },
        [arn('us-east-1', 'ec2:instance/i-0bbb')]: { env: 'staging' },
        [arn('us-east-1', 'lambda:function:checkout-api')]: { env: 'prod', service: 'checkout' },
        [arn('us-east-1', 'sqs:orders')]: { env: 'prod' },
      },
    },
    'eu-west-1': {
      metrics: [
        { namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: { InstanceId: 'i-0ccc' } },
        { namespace: 'AWS/RDS', metricName: 'CPUUtilization', dimensions: { DBInstanceIdentifier: 'orders-db' } },
      ],
      instances: [{ id: 'i-0ccc', type: 'c7i.xlarge', az: 'eu-west-1c', platform: 'windows', tags: { env: 'prod' } }],
      resources: {
        [arn('eu-west-1', 'ec2:instance/i-0ccc')]: { env: 'prod' },
        [arn('eu-west-1', 'rds:db:orders-db')]: { env: 'prod', 'aws:cloudformation:stack-name': 'orders' },
      },
    },
  };
}

function fake(opts: FakeAwsOptions = {}): FakeAws {
  return fakeAws({ keys: { [KEY]: SECRET }, users: { [KEY]: 'opsvorn-poller' }, regions: world(), listPageSize: 50, ...opts });
}

/** Metrics the default namespaces cover in both regions (everything but Acme/Shop). */
const DEFAULT_POLLED = 4 + 4 + 1 + VOLUMES + 2;

async function createAccount(body: Json): Promise<Json> {
  return h.api('POST', '/cloud/accounts', { provider: 'aws', name: `AWS ${Math.random().toString(36).slice(2, 8)}`, secrets: { accessKeyId: KEY, secretAccessKey: SECRET }, ...body });
}

async function poll(id: string): Promise<{ result: Json; account: Json }> {
  return h.api('POST', `/cloud/accounts/${id}/poll`);
}

async function pollSummary(id: string): Promise<Json> {
  const activity = await h.api('GET', '/aws/activity');
  return activity.polls.find((p: Json) => p.cloudAccountId === id);
}

const queriesOf = (params: Record<string, string>) => Object.keys(params).filter((k) => /^MetricDataQueries\.member\.\d+\.Id$/.test(k)).length;
const named = (namespace: string, metric: string) => metricSink.samples.filter((s) => s.name === awsMetricName(namespace, metric));

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  setAwsDeps({});
  await h?.close();
});

beforeEach(() => {
  metricSink.samples.length = 0;
  metricSink.fail = false;
  clock = T0;
});

afterEach(() => {
  resetAwsSessions();
  resetServerCredentials();
});

describe('polling an account with an access key', () => {
  const late = { invocations: 0 };
  const aws = fake({ regions: world(ACCOUNT, { late }) });
  let id: string;

  it('reads metrics, resource tags and EC2 instances of every region', async () => {
    connect(aws);
    id = (await createAccount({ config: { regions: ['us-east-1', 'eu-west-1'] } })).id;
    const { result, account } = await poll(id);
    expect(result).toMatchObject({ ok: true, message: `${DEFAULT_POLLED} metrics polled (4 statistics each); 3 running EC2 instances in 2 regions` });
    expect(account).toMatchObject({ status: 'ok', lastError: null, externalId: ACCOUNT });
    // Every request was signed correctly (the fake verifies SigV4) and went to its region.
    expect(aws.calls.filter((c) => c.status !== 200)).toEqual([]);
    expect(aws.calls.every((c) => c.accessKeyId === KEY)).toBe(true);
    expect(aws.callsOf('sts:GetCallerIdentity')).toHaveLength(1);

    // ListMetrics: the default namespaces, recently active metrics, following NextToken.
    const lists = aws.callsOf('cloudwatch:ListMetrics', 'us-east-1');
    expect(lists.every((c) => c.params.RecentlyActive === 'PT3H')).toBe(true);
    expect(new Set(lists.map((c) => c.params.Namespace))).toEqual(new Set(['AWS/EC2', 'AWS/EBS', 'AWS/ApplicationELB', 'AWS/RDS', 'AWS/Lambda', 'AWS/SQS', 'AWS/DynamoDB']));
    expect(lists.filter((c) => c.params.Namespace === 'AWS/EBS').map((c) => Boolean(c.params.NextToken))).toEqual([false, true, true]);

    // GetMetricData: 139 metrics in us-east-1 are two calls (125 metrics × 4 statistics, then 14).
    const reads = aws.callsOf('cloudwatch:GetMetricData', 'us-east-1');
    expect(reads.map((c) => queriesOf(c.params)).sort((a, b) => b - a)).toEqual([500, 56]);
    for (const c of [...reads, ...aws.callsOf('cloudwatch:GetMetricData', 'eu-west-1')]) {
      expect(c.params).toMatchObject({
        StartTime: new Date(END - 3 * PERIOD).toISOString(),
        EndTime: new Date(END).toISOString(),
        'MetricDataQueries.member.1.MetricStat.Period': '300',
        'MetricDataQueries.member.1.MetricStat.Stat': 'SampleCount',
        'MetricDataQueries.member.4.MetricStat.Stat': 'Maximum',
      });
    }
    expect(metricSink.samples).toHaveLength(DEFAULT_POLLED * 3);
    expect(named('Acme/Shop', 'Orders')).toEqual([]);

    // A datapoint: CloudWatch's statistics as a distribution, tagged with the resource's tags.
    const cpu = named('AWS/EC2', 'CPUUtilization').find((s) => s.tags.instanceid === 'i-0aaa' && s.timestamp === END - PERIOD)!;
    const dp = gauge({ base: 42, ceiling: 100, seed: 'cpu-a' })(END - PERIOD, 300)!;
    expect(cpu).toMatchObject({
      kind: 'distribution',
      host: 'i-0aaa',
      unit: 'percent',
      value: dp.sum / dp.count,
      summary: { count: dp.count, sum: dp.sum, min: dp.min, max: dp.max },
      tags: { instanceid: 'i-0aaa', name: 'web-1', env: 'prod', team: 'shop', region: 'us-east-1', aws_account: ACCOUNT },
    });
    const inv = named('AWS/Lambda', 'Invocations').find((s) => s.tags.functionname === 'checkout-api')!;
    expect(inv.tags).toMatchObject({ service: 'checkout', env: 'prod' });
    expect(inv.host).toBeNull();
    expect(named('AWS/Lambda', 'Invocations').find((s) => s.tags.functionname === 'thumbnailer')!.tags.env).toBeUndefined();
    expect(named('AWS/RDS', 'CPUUtilization')[0]!.tags).toMatchObject({ region: 'eu-west-1', env: 'prod', 'aws_cloudformation_stack-name': 'orders' });

    // EC2 instances are hosts (stopped ones are not).
    const { hosts } = await h.api('GET', '/infrastructure/hosts?limit=50');
    expect(hosts.map((x: Json) => x.name).sort()).toEqual(['i-0aaa', 'i-0bbb', 'i-0ccc']);
    const { host } = await h.api('GET', '/infrastructure/hosts/i-0aaa');
    expect(host.sources).toEqual(['aws']);
    expect(host.tags).toMatchObject({ name: 'web-1', env: 'prod', region: 'us-east-1', 'availability-zone': 'us-east-1b', 'instance-type': 'm7g.large', aws_account: ACCOUNT, image: 'ami-0aaa1111' });
    expect(host.meta).toMatchObject({ platform: 'linux', arch: 'arm64', cpuCores: 2, ips: ['10.0.1.20', '54.12.0.7'], bootTime: '2025-01-15T09:30:00.000Z' });
    expect((await h.api('GET', '/infrastructure/hosts/i-0ccc')).host.meta).toMatchObject({ platform: 'win32', os: 'Windows' });

    // The poll summary of the AWS Cloud page.
    const summary = await pollSummary(id);
    expect(summary).toMatchObject({ awsAccountId: ACCOUNT, arn: USER_ARN, periodSeconds: 300 });
    expect(summary.monthlyCostUsd).toBeGreaterThan(0);
    const east = summary.regions.find((r: Json) => r.region === 'us-east-1');
    expect(east).toMatchObject({ metrics: 4 + 4 + 1 + VOLUMES, instances: 2, resources: 4, streamed: [], truncated: 0, errors: [], readUntil: new Date(END).toISOString() });
    expect(east.namespaces).toEqual(
      expect.arrayContaining([
        { namespace: 'AWS/EBS', metrics: VOLUMES },
        { namespace: 'AWS/Lambda', metrics: 4 },
      ]),
    );
  });

  it('reads the next period and only the growth of late datapoints', async () => {
    const before = { lists: aws.callsOf('cloudwatch:ListMetrics').length, tags: aws.callsOf('tag:GetResources').length, ids: aws.callsOf('sts:GetCallerIdentity').length };
    aws.calls.length = 0;
    late.invocations = 7;
    clock = T0 + PERIOD;
    const { result } = await poll(id);
    expect(result.ok).toBe(true);
    // Metric lists, tags and the identity are cached; the instances are read every poll.
    expect(aws.callsOf('cloudwatch:ListMetrics')).toHaveLength(0);
    expect(aws.callsOf('tag:GetResources')).toHaveLength(0);
    expect(aws.callsOf('sts:GetCallerIdentity')).toHaveLength(0);
    expect(before.lists).toBeGreaterThan(0);
    expect(before.tags + before.ids).toBeGreaterThan(0);
    expect(aws.callsOf('ec2:DescribeInstances')).toHaveLength(2);
    // The window re-reads the last 10 minutes for late data.
    expect(aws.callsOf('cloudwatch:GetMetricData')[0]!.params).toMatchObject({
      StartTime: new Date(END - 2 * PERIOD).toISOString(),
      EndTime: new Date(END + PERIOD).toISOString(),
    });
    // One new period of every metric, and the 7 late invocations as their own datapoint.
    expect(metricSink.samples).toHaveLength(DEFAULT_POLLED + 1);
    expect(metricSink.samples.filter((s) => s.timestamp === END)).toHaveLength(DEFAULT_POLLED);
    const lateDp = metricSink.samples.filter((s) => s.timestamp === END - PERIOD);
    expect(lateDp).toHaveLength(1);
    expect(lateDp[0]).toMatchObject({ name: awsMetricName('AWS/Lambda', 'Invocations'), summary: { count: 7, sum: 7 }, tags: { functionname: 'checkout-api' } });
  });

  it('skips GetMetricData until a new period has closed', async () => {
    aws.calls.length = 0;
    clock = T0 + PERIOD + 30_000;
    const { result } = await poll(id);
    expect(result).toMatchObject({ ok: true, message: `${DEFAULT_POLLED} metrics polled (4 statistics each); 3 running EC2 instances in 2 regions` });
    expect(aws.callsOf('cloudwatch:GetMetricData')).toHaveLength(0);
    expect(metricSink.samples).toHaveLength(0);
  });

  it('stores the datapoints again after the metrics store failed, without duplicates', async () => {
    clock = T0 + 2 * PERIOD;
    metricSink.fail = true;
    const failed = await poll(id);
    expect(failed.result.ok).toBe(false);
    // The same problem in both regions is one problem.
    expect(failed.result.message).toBe('Collected 3 records, but: Telemetry storage for metrics is temporarily unavailable; retry later (us-east-1, eu-west-1)');
    expect(failed.account).toMatchObject({ status: 'error', lastError: failed.result.message });
    expect((await pollSummary(id)).regions[0].readUntil).toBe(new Date(END + PERIOD).toISOString());

    metricSink.fail = false;
    const retried = await poll(id);
    expect(retried.result.ok).toBe(true);
    expect(retried.account).toMatchObject({ status: 'ok', lastError: null });
    expect(metricSink.samples).toHaveLength(DEFAULT_POLLED);
    expect(metricSink.samples.every((s) => s.timestamp === END + PERIOD)).toBe(true);
    expect((await pollSummary(id)).regions[0].readUntil).toBe(new Date(END + 2 * PERIOD).toISOString());
  });
});

describe('choosing what to poll', () => {
  it('leaves namespaces that a metric stream delivers to the stream', async () => {
    const account = '222233334444';
    const aws = fake({ account, regions: world(account) });
    connect(aws);
    awsState(h.opsvorn.ctx).noteStream(account, 'us-east-1', 'AWS/Lambda', T0 - MIN);
    awsState(h.opsvorn.ctx).noteStream(account, 'us-east-1', 'AWS/SQS', T0 - 20 * MIN);
    const { id } = await createAccount({ config: { regions: ['us-east-1'], collectResources: false } });
    const { result } = await poll(id);
    expect(result).toMatchObject({ ok: true, message: `${4 + 1 + VOLUMES} metrics polled (4 statistics each); 1 namespace from metric streams in 1 region` });
    expect(named('AWS/Lambda', 'Invocations')).toEqual([]);
    expect(named('AWS/SQS', 'ApproximateNumberOfMessagesVisible')).toHaveLength(3);
    expect((await pollSummary(id)).regions[0]).toMatchObject({ streamed: ['AWS/Lambda'], instances: null, resources: null });
    expect(aws.callsOf('ec2:DescribeInstances')).toEqual([]);
    expect(aws.callsOf('tag:GetResources')).toEqual([]);
  });

  it('applies namespaces, exclusions, metric name filters and tag filters', async () => {
    const aws = fake();
    connect(aws);
    const { id } = await createAccount({
      config: {
        regions: ['us-east-1'],
        namespaces: [],
        excludeNamespaces: ['AWS/EBS'],
        metricFilters: { 'AWS/Lambda': { include: ['Invocations', 'Err*'] }, 'AWS/EC2': { exclude: ['network*'] } },
        tagFilters: ['env:prod', 'env:qa*'],
      },
    });
    const { result } = await poll(id);
    // EC2 CPU of i-0aaa, checkout-api Invocations and Errors, the orders queue, and Acme/Shop
    // (no resource dimension, so tag filters do not apply).
    expect(result).toMatchObject({ ok: true, message: '5 metrics polled (4 statistics each); 1 running EC2 instance in 1 region' });
    const lists = aws.callsOf('cloudwatch:ListMetrics');
    expect(lists.every((c) => c.params.Namespace === undefined)).toBe(true);
    expect(lists).toHaveLength(Math.ceil((10 + VOLUMES) / 50));
    expect(new Set(metricSink.samples.map((s) => `${s.name} ${s.tags.instanceid ?? s.tags.functionname ?? s.tags.queuename ?? s.tags.market}`))).toEqual(
      new Set([
        `${awsMetricName('AWS/EC2', 'CPUUtilization')} i-0aaa`,
        `${awsMetricName('AWS/Lambda', 'Invocations')} checkout-api`,
        `${awsMetricName('AWS/Lambda', 'Errors')} checkout-api`,
        `${awsMetricName('AWS/SQS', 'ApproximateNumberOfMessagesVisible')} orders`,
        `${awsMetricName('Acme/Shop', 'Orders')} EU`,
      ]),
    );
  });

  it('stops at the per-region metric limit and says so', async () => {
    const aws = fake();
    connect(aws);
    const { id } = await createAccount({ config: { regions: ['us-east-1'], namespaces: ['AWS/EBS'], maxMetrics: 100, collectResources: false } });
    const { result } = await poll(id);
    expect(result.message).toBe(`100 metrics polled (4 statistics each); ${VOLUMES - 100} metrics over the limit of 100 per region were skipped in 1 region`);
    expect((await pollSummary(id)).regions[0]).toMatchObject({ metrics: 100, truncated: VOLUMES - 100 });
  });

  it.each([
    [1, `1 metric polled (4 statistics each); ${VOLUMES - 1} metrics over the limit of 1 per region were skipped in 1 region`],
    [VOLUMES - 1, `${VOLUMES - 1} metrics polled (4 statistics each); 1 metric over the limit of ${VOLUMES - 1} per region was skipped in 1 region`],
  ])('words the outcome for a single metric (limit %i)', async (maxMetrics, message) => {
    const aws = fake();
    connect(aws);
    const { id } = await createAccount({ config: { regions: ['us-east-1'], namespaces: ['AWS/EBS'], maxMetrics, collectResources: false } });
    const { result } = await poll(id);
    expect(result.message).toBe(message);
  });

  it('only pushes when polling is off', async () => {
    const aws = fake();
    connect(aws);
    const { id } = await createAccount({ config: { polling: false } });
    expect((await poll(id)).result).toMatchObject({ ok: true, message: 'This account only pushes data (polling is off)' });
    expect(aws.calls).toEqual([]);
  });
});

describe('roles', () => {
  const ROLE_ACCOUNT = '444455556666';
  const ROLE_ARN = `arn:aws:iam::${ROLE_ACCOUNT}:role/OpsvornPolling`;
  const SERVER_ARN = `arn:aws:iam::${ACCOUNT}:user/opsvorn-server`;
  const SERVER_KEY = 'AKIAFAKESERVER000001';
  const SERVER_SECRET = 'fakeServerSecret/0000000000000000000000001';
  let saved: string | undefined;

  beforeAll(() => {
    saved = process.env.OPSVORN_AWS_PRINCIPAL_ARN;
    process.env.OPSVORN_AWS_PRINCIPAL_ARN = SERVER_ARN;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.OPSVORN_AWS_PRINCIPAL_ARN;
    else process.env.OPSVORN_AWS_PRINCIPAL_ARN = saved;
  });

  it("assumes the role with the account's external id, using the server's credentials", async () => {
    const aws = fakeAws({
      keys: { [SERVER_KEY]: SERVER_SECRET },
      users: { [SERVER_KEY]: 'opsvorn-server' },
      roles: {},
      accounts: { [ROLE_ACCOUNT]: world(ROLE_ACCOUNT) },
    });
    connect(aws, { AWS_ACCESS_KEY_ID: SERVER_KEY, AWS_SECRET_ACCESS_KEY: SERVER_SECRET, OPSVORN_AWS_PRINCIPAL_ARN: SERVER_ARN });

    // The wizard: create the account disabled, show the role setup, then enable it with the role.
    const created = await h.api('POST', '/cloud/accounts', { provider: 'aws', name: 'Production', enabled: false, config: { regions: ['us-east-1'] } });
    const setup = await h.api('GET', `/aws/accounts/${created.id}/role-setup`);
    expect(setup.externalId).toMatch(/^opsvorn-[0-9a-f]{32}$/);
    expect(setup.principalArn).toBe(SERVER_ARN);
    expect(JSON.parse(setup.trustPolicy).Statement[0]).toMatchObject({
      Effect: 'Allow',
      Principal: { AWS: SERVER_ARN },
      Action: 'sts:AssumeRole',
      Condition: { StringEquals: { 'sts:ExternalId': setup.externalId } },
    });
    expect(JSON.parse(setup.permissionsPolicy).Statement[0].Action).toEqual(['cloudwatch:GetMetricData', 'cloudwatch:ListMetrics', 'ec2:DescribeInstances', 'tag:GetResources']);
    aws.roles.set(ROLE_ARN, { externalId: setup.externalId, trusted: [SERVER_ARN] });
    await h.api('PATCH', `/cloud/accounts/${created.id}`, { enabled: true, config: { regions: ['us-east-1'], roleArn: ROLE_ARN } });

    const test = await h.api('POST', '/cloud/accounts/test', { id: created.id });
    expect(test).toMatchObject({ ok: true, details: { awsAccountId: ROLE_ACCOUNT, externalId: setup.externalId, principal: `role ${ROLE_ARN}`, missing: [] } });
    expect(test.message).toBe(
      `Connected to AWS account ${ROLE_ACCOUNT} as arn:aws:sts::${ROLE_ACCOUNT}:assumed-role/OpsvornPolling/opsvorn-${created.id.slice(0, 8)}; found 4 active metrics in AWS/EC2 and 2 running EC2 instances in us-east-1.`,
    );

    const { result, account } = await poll(created.id);
    expect(result.ok).toBe(true);
    expect(account).toMatchObject({ status: 'ok', externalId: ROLE_ACCOUNT });
    const assume = aws.callsOf('sts:AssumeRole');
    expect(assume.length).toBeGreaterThanOrEqual(1);
    expect(assume[0]).toMatchObject({ accessKeyId: SERVER_KEY, params: { RoleArn: ROLE_ARN, ExternalId: setup.externalId, RoleSessionName: `opsvorn-${created.id.slice(0, 8)}`, DurationSeconds: '3600' } });
    // Everything else runs as the role, with its temporary credentials.
    expect(aws.calls.filter((c) => c.action !== 'AssumeRole').every((c) => c.accessKeyId.startsWith('ASIA') && c.status === 200)).toBe(true);
    expect(metricSink.samples.length).toBeGreaterThan(0);
    expect(metricSink.samples.every((s) => s.tags.aws_account === ROLE_ACCOUNT)).toBe(true);
  });

  it('explains a role it cannot assume', async () => {
    const aws = fakeAws({ keys: { [KEY]: SECRET }, users: { [KEY]: 'opsvorn-poller' }, roles: { [ROLE_ARN]: { externalId: 'the-right-one' } } });
    connect(aws);
    const { id } = await createAccount({ config: { regions: ['us-east-1'], roleArn: ROLE_ARN, roleExternalId: 'not-the-right-one' } });
    const { result, account } = await poll(id);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(
      /^Opsvorn could not assume the role \(AccessDenied\): the role's trust policy must allow access key AKIA…0001 to call sts:AssumeRole with the external id shown in the setup.*AWS said: User: arn:aws:iam::111122223333:user\/opsvorn-poller is not authorized to perform: sts:AssumeRole/,
    );
    expect(account).toMatchObject({ status: 'error', lastError: result.message });
    expect(aws.callsOf('sts:AssumeRole')[0]!.params.ExternalId).toBe('not-the-right-one');
    expect(aws.calls.filter((c) => c.action !== 'AssumeRole')).toEqual([]);
  });
});

describe('a custom endpoint', () => {
  const ROLE_ACCOUNT = '444455556666';
  const ROLE_ARN = `arn:aws:iam::${ROLE_ACCOUNT}:role/OpsvornPolling`;
  const aws = fakeAws({
    keys: { [KEY]: SECRET },
    users: { [KEY]: 'opsvorn-poller' },
    roles: { [ROLE_ARN]: { externalId: 'acme-endpoint-test' } },
    accounts: { [ROLE_ACCOUNT]: world(ROLE_ACCOUNT) },
  });
  let server: FakeAwsServer;

  beforeAll(async () => {
    server = await serveFakeAws(aws);
  });
  afterAll(async () => {
    await server?.close();
  });

  it('sends every call, STS included, to the endpointUrl over HTTP, signed for its host and port', async () => {
    // No injected fetch: the poller makes real HTTP requests to the fake on 127.0.0.1.
    setAwsDeps({ now: () => clock, env: { env: {}, fetch: (url, init) => fetch(url, init), readFile: noFiles, homeDir: '/nonexistent' } });
    const { id } = await createAccount({
      config: { regions: ['us-east-1', 'eu-west-1'], roleArn: ROLE_ARN, roleExternalId: 'acme-endpoint-test', endpointUrl: server.url },
    });
    const { result, account } = await poll(id);
    expect(result).toMatchObject({ ok: true, message: `${DEFAULT_POLLED} metrics polled (4 statistics each); 3 running EC2 instances in 2 regions` });
    expect(account).toMatchObject({ status: 'ok', externalId: ROLE_ACCOUNT });
    expect(aws.calls.length).toBeGreaterThan(0);
    expect(aws.calls.filter((c) => c.status !== 200)).toEqual([]);
    expect(aws.callsOf('sts:AssumeRole')[0]).toMatchObject({ accessKeyId: KEY, region: 'us-east-1', params: { RoleArn: ROLE_ARN, ExternalId: 'acme-endpoint-test' } });
    expect(new Set(aws.callsOf('cloudwatch:GetMetricData').map((c) => c.region))).toEqual(new Set(['us-east-1', 'eu-west-1']));
    expect(metricSink.samples).toHaveLength(DEFAULT_POLLED * 3);
    expect(metricSink.samples.every((s) => s.tags.aws_account === ROLE_ACCOUNT)).toBe(true);
  });
});

describe('errors', () => {
  it('reports a missing permission and recovers when it is granted', async () => {
    const aws = fake({ deny: ['ec2:DescribeInstances'] });
    connect(aws);
    const { id } = await createAccount({ config: { regions: ['us-east-1'] } });
    const { result, account } = await poll(id);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(
      /^Collected \d+ records, but: Access denied for ec2:DescribeInstances \(UnauthorizedOperation\)\. Add "ec2:DescribeInstances" to the IAM policy of access key AKIA…0001 \(the Opsvorn CloudFormation stack's polling role has it\)\. AWS said: You are not authorized/,
    );
    expect(account).toMatchObject({ status: 'error' });
    expect(account.lastDataAt).not.toBeNull();
    // Metrics were still read.
    expect(metricSink.samples.length).toBe((4 + 4 + 1 + VOLUMES) * 3);
    expect((await pollSummary(id)).regions[0].errors).toEqual([expect.stringMatching(/^Access denied for ec2:DescribeInstances/)]);

    aws.deny.delete('ec2:DescribeInstances');
    clock = T0 + PERIOD;
    expect((await poll(id)).account).toMatchObject({ status: 'ok', lastError: null });
  });

  it('names the region of a problem when an account has several', async () => {
    const aws = fake();
    connect(aws);
    aws.failNext('tag:GetResources', 'unavailable', 4);
    const { id } = await createAccount({ config: { regions: ['us-east-1', 'eu-west-1'], pollMetrics: false } });
    const { result } = await poll(id);
    expect(result.message).toMatch(/^Collected 3 records, but: tag:GetResources failed: ServiceUnavailableException \(HTTP 503\)\..* \(us-east-1\)$/);
    expect(aws.callsOf('tag:GetResources', 'us-east-1')).toHaveLength(4);
  }, 30_000);

  it('rejects bad credentials before polling anything', async () => {
    const aws = fake();
    connect(aws);
    const wrong = await createAccount({ config: { regions: ['us-east-1'] }, secrets: { accessKeyId: KEY, secretAccessKey: 'not-the-secret' } });
    expect((await poll(wrong.id)).result.message).toBe('The secret access key does not match the access key id (SignatureDoesNotMatch). Re-enter the secret access key.');
    const unknown = await createAccount({ config: { regions: ['us-east-1'] }, secrets: { accessKeyId: 'AKIAUNKNOWN000000001', secretAccessKey: SECRET } });
    expect((await poll(unknown.id)).result.message).toMatch(/^AWS does not recognize the access key \(InvalidClientTokenId\): check the access key id/);
    expect(aws.calls.map((c) => c.action)).toEqual(['GetCallerIdentity', 'GetCallerIdentity']);
  });
});

describe('Test connection', () => {
  it('checks the credentials and each permission the poller needs', async () => {
    const aws = fake();
    connect(aws);
    const body = { provider: 'aws', config: { regions: ['us-east-1', 'eu-west-1'] }, secrets: { accessKeyId: KEY, secretAccessKey: SECRET } };
    const ok = await h.api('POST', '/cloud/accounts/test', body);
    expect(ok).toMatchObject({
      ok: true,
      message: `Connected to AWS account ${ACCOUNT} as ${USER_ARN}; found 4 active metrics in AWS/EC2 and 2 running EC2 instances in us-east-1. The other 1 region is checked by the first poll.`,
      details: { region: 'us-east-1', principal: 'access key AKIA…0001', awsAccountId: ACCOUNT, arn: USER_ARN, missing: [] },
    });
    expect(ok.details.permissions.map((p: Json) => [p.action, p.ok])).toEqual([
      ['cloudwatch:ListMetrics', true],
      ['cloudwatch:GetMetricData', true],
      ['ec2:DescribeInstances', true],
      ['tag:GetResources', true],
    ]);

    aws.deny.add('cloudwatch:GetMetricData');
    aws.deny.add('tag:GetResources');
    const denied = await h.api('POST', '/cloud/accounts/test', body);
    expect(denied.ok).toBe(false);
    expect(denied.message).toMatch(
      new RegExp(`^Connected to AWS account ${ACCOUNT} as ${USER_ARN}, but 2 of 4 checks failed\\. Access denied for cloudwatch:GetMetricData \\(AccessDenied\\)\\. Add "cloudwatch:GetMetricData" to the IAM policy of access key AKIA…0001`),
    );
    expect(denied.details.missing).toEqual(['cloudwatch:GetMetricData', 'tag:GetResources']);
    expect(denied.details.permissions[3].message).toMatch(/^Access denied for tag:GetResources \(AccessDeniedException\)/);
  });

  it('explains unknown keys and wrong secrets', async () => {
    connect(fake());
    const test = (secrets: Json) => h.api('POST', '/cloud/accounts/test', { provider: 'aws', config: {}, secrets });
    expect(await test({ accessKeyId: KEY, secretAccessKey: 'wrong' })).toMatchObject({ ok: false, message: expect.stringMatching(/^The secret access key does not match/) });
    expect(await test({ accessKeyId: 'AKIANOBODY0000000001', secretAccessKey: SECRET })).toMatchObject({ ok: false, message: expect.stringMatching(/^AWS does not recognize the access key/) });
  });
});

describe('the AWS client', () => {
  const client = (aws: FakeAws, opts: Partial<ConstructorParameters<typeof AwsClient>[0]> = {}) =>
    new AwsClient({ region: 'us-east-1', credentials: staticCredentials(KEY, SECRET), fetch: aws.fetch, baseDelayMs: 1, ...opts });

  it('retries throttled and unavailable calls with backoff', async () => {
    const aws = fake();
    aws.failNext('cloudwatch:ListMetrics', 'throttle', 2);
    aws.failNext('ec2:DescribeInstances', 'throttle', 1);
    aws.failNext('tag:GetResources', 'unavailable', 1);
    const c = client(aws);
    expect((await listMetrics(c, 'AWS/EC2')).metrics).toHaveLength(4);
    expect((await describeInstances(c, { awsAccount: ACCOUNT, filters: [], now: T0 })).hosts).toHaveLength(2);
    await c.json('tagging', 'ResourceGroupsTaggingAPI_20170126.GetResources', {});
    expect(aws.calls.map((x) => `${x.action} ${x.status}`)).toEqual([
      'ListMetrics 400',
      'ListMetrics 400',
      'ListMetrics 200',
      'DescribeInstances 503',
      'DescribeInstances 200',
      'GetResources 503',
      'GetResources 200',
    ]);
  });

  it('gives up after the last attempt with an explanation', async () => {
    const aws = fake();
    aws.failNext('cloudwatch:ListMetrics', 'throttle', 4);
    const err = await listMetrics(client(aws, { maxAttempts: 3 }), null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AwsApiError);
    expect(aws.calls).toHaveLength(3);
    expect(describeAwsError(err)).toBe(
      'AWS throttled cloudwatch:ListMetrics (Throttling) even after backing off. Poll fewer namespaces or regions, use a longer period, or switch to Metric Streams.',
    );
  });

  it("corrects for a server clock that is off, from AWS's Date header", async () => {
    const aws = fake({ now: () => Date.now() + 40 * MIN });
    const c = client(aws);
    const id = await c.query('sts', 'GetCallerIdentity');
    expect(id).toBeTruthy();
    await c.json('tagging', 'ResourceGroupsTaggingAPI_20170126.GetResources', {});
    await listMetrics(c, 'AWS/EC2');
    expect(aws.calls.map((x) => `${x.action} ${x.status}`)).toEqual(['GetCallerIdentity 403', 'GetCallerIdentity 200', 'GetResources 200', 'ListMetrics 200']);

    // A wrong secret is not mistaken for a clock problem.
    const wrong = fake();
    const err = await client(wrong, { credentials: staticCredentials(KEY, 'wrong') })
      .query('sts', 'GetCallerIdentity')
      .catch((e: unknown) => e);
    expect((err as AwsApiError).code).toBe('SignatureDoesNotMatch');
    expect(wrong.calls).toHaveLength(1);
  });

  it('reports a clock that stays off after correcting it as a clock problem', async () => {
    let skew = 40 * MIN;
    const aws = fake({ now: () => Date.now() + skew });
    const c = client(aws, { fetch: async (url, init) => {
      const res = await aws.fetch(url, init);
      skew += 40 * MIN;
      return res;
    } });
    const err = await c.query('sts', 'GetCallerIdentity').catch((e: unknown) => e);
    expect(aws.calls).toHaveLength(2);
    expect(describeAwsError(err)).toMatch(/^AWS rejected the request time \(SignatureDoesNotMatch\): the Opsvorn server clock is off\. Sync it with NTP\. AWS said: Signature expired:/);
  });
});

describe('reading CloudWatch and EC2', () => {
  const client = (aws: FakeAws) => new AwsClient({ region: 'us-east-1', credentials: staticCredentials(KEY, SECRET), fetch: aws.fetch, baseDelayMs: 1 });

  it('stops listing at the page limit and says the list is truncated', async () => {
    const aws = fake({ listPageSize: 4 });
    const listed = await listMetrics(client(aws), null, 2);
    expect(listed).toMatchObject({ truncated: true });
    expect(listed.metrics).toHaveLength(8);
    expect(listed.metrics[0]).toEqual({ namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: { InstanceId: 'i-0aaa' } });
  });

  it('merges GetMetricData pages and reports metrics AWS refused', async () => {
    const forbidden = { namespace: 'Acme/Secret', metricName: 'Revenue', dimensions: {}, status: 'Forbidden' as const };
    const regions = world();
    regions['us-east-1']!.metrics!.push(forbidden);
    const aws = fake({ regions, dataPageSize: 7 });
    const metrics: ListedMetric[] = [
      { namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: { InstanceId: 'i-0aaa' } },
      { namespace: 'AWS/Lambda', metricName: 'Duration', dimensions: { FunctionName: 'checkout-api' } },
      { namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: { InstanceId: 'i-gone' } },
      { namespace: 'Acme/Secret', metricName: 'Revenue', dimensions: {} },
    ];
    const read = await getMetricData(client(aws), metrics, END - 6 * PERIOD, END, 300);
    // 2 metrics × 4 statistics × 6 periods = 48 datapoints in pages of 7.
    expect(aws.callsOf('cloudwatch:GetMetricData')).toHaveLength(7);
    const cpu = gauge({ base: 42, ceiling: 100, seed: 'cpu-a' });
    expect(read.values.get(0)!.size).toBe(6);
    for (let t = END - 6 * PERIOD; t < END; t += PERIOD) {
      const dp = cpu(t, 300)!;
      expect(read.values.get(0)!.get(t)).toEqual({ count: dp.count, sum: dp.sum, min: dp.min, max: dp.max });
    }
    expect(read.values.get(1)!.size).toBe(6);
    expect(read.values.get(2)?.size ?? 0).toBe(0);
    expect(read.failed).toEqual([{ metric: metrics[3], status: 'Forbidden', message: 'You are not authorized to access this metric.' }]);
    // Request shape: 4 statistics per metric with ids AWS accepts, and pages after the first carry NextToken.
    const first = aws.callsOf('cloudwatch:GetMetricData')[0]!.params;
    expect(first['MetricDataQueries.member.5.Id']).toBe('m1_0');
    expect(first['MetricDataQueries.member.5.MetricStat.Metric.Dimensions.member.1.Name']).toBe('FunctionName');
    expect(aws.callsOf('cloudwatch:GetMetricData').slice(1).every((c) => c.params.NextToken)).toBe(true);
  });

  it('pages DescribeInstances and maps instances to hosts', async () => {
    const regions = world();
    regions['us-east-1']!.instances!.push(...Array.from({ length: 11 }, (_, i) => ({ id: `i-1${String(i).padStart(3, '0')}`, tags: { pool: 'batch' } })));
    const aws = fake({ regions, ec2PageSize: 5 });
    const { hosts, truncated } = await describeInstances(client(aws), { awsAccount: ACCOUNT, filters: parseTagFilters(['pool:batch']), now: T0 });
    expect(truncated).toBe(false);
    expect(hosts).toHaveLength(11);
    expect(aws.callsOf('ec2:DescribeInstances')).toHaveLength(3);
    expect(aws.callsOf('ec2:DescribeInstances')[0]!.params).toMatchObject({ 'Filter.1.Name': 'instance-state-name', 'Filter.1.Value.1': 'running', MaxResults: '1000' });
    expect(hosts[0]).toMatchObject({ name: 'i-1000', source: 'aws', agent: false, seenAt: T0, tags: { pool: 'batch', region: 'us-east-1', aws_account: ACCOUNT } });
    const limited = await describeInstances(client(aws), { awsAccount: null, filters: [], now: T0, maxPages: 1 });
    expect(limited).toMatchObject({ truncated: true });
    expect(limited.hosts).toHaveLength(5);
    expect(limited.hosts[0]!.tags!.aws_account).toBeUndefined();
  });
});
