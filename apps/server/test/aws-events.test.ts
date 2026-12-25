// EventBridge API destination (POST /aws/events): AWS service events → logs and change events.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ChangeEventInput, setChangeEventSink } from '../src/telemetry/intake/changes';
import { bootIntake, type Harness } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));

const ACCOUNT = '111122223333';
let h: Harness;
const changes: ChangeEventInput[] = [];

beforeAll(async () => {
  h = await bootIntake();
  setChangeEventSink(async (_ctx, events) => {
    changes.push(...events);
  });
});

afterAll(async () => {
  setChangeEventSink(null);
  await h?.close();
});

beforeEach(() => {
  stores.reset();
  changes.length = 0;
});

/** Posts like an EventBridge API destination whose connection sends the ingest key as X-Opsvorn-Key. */
const post = (payload: unknown, key: string | null = h.key) =>
  h.send('POST', '/aws/events', payload, { key: null, headers: key ? { 'x-opsvorn-key': key } : {} });

const event = (source: string, detailType: string, detail: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  version: '0',
  id: `evt-${Math.random().toString(36).slice(2)}`,
  'detail-type': detailType,
  source,
  account: ACCOUNT,
  time: '2024-10-27T19:30:00Z',
  region: 'us-west-2',
  resources: [],
  detail,
  ...extra,
});

describe('EventBridge events', () => {
  it('maps ECS deployment state changes to deployment events', async () => {
    const arn = `arn:aws:ecs:us-west-2:${ACCOUNT}:service/prod/payments-api`;
    const started = event('aws.ecs', 'ECS Deployment State Change', { eventType: 'INFO', eventName: 'SERVICE_DEPLOYMENT_IN_PROGRESS', deploymentId: 'ecs-svc/9876', updatedAt: '2024-10-27T19:29:00Z', reason: 'ECS deployment ecs-svc/9876 in progress.' }, { resources: [arn] });
    const failed = event('aws.ecs', 'ECS Deployment State Change', { eventType: 'ERROR', eventName: 'SERVICE_DEPLOYMENT_FAILED', deploymentId: 'ecs-svc/9876', updatedAt: '2024-10-27T19:35:00Z', reason: 'ECS deployment circuit breaker: task failed to start.' }, { resources: [arn], time: '2024-10-27T19:35:00Z' });

    const res = await post(started);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 1, changes: 1, invalid: 0, errors: [] });
    expect((await post(failed)).statusCode).toBe(202);

    expect(changes).toEqual([
      expect.objectContaining({ kind: 'deployment', title: 'ECS deployment of payments-api in progress', service: 'payments-api', alertType: 'info', source: 'aws', dedupKey: 'aws:ecs:ecs-svc/9876:IN_PROGRESS', timestamp: Date.parse('2024-10-27T19:30:00Z') }),
      expect.objectContaining({ title: 'ECS deployment of payments-api failed', alertType: 'error', dedupKey: 'aws:ecs:ecs-svc/9876:FAILED', text: expect.stringContaining('circuit breaker') }),
    ]);
    expect(changes[0]!.tags).toEqual({ event_source: 'aws.ecs', region: 'us-west-2', aws_account: ACCOUNT, cluster: 'prod' });

    expect(stores.logs).toHaveLength(2);
    expect(stores.logs[1]).toMatchObject({ source: 'eventbridge', service: 'payments-api', status: 'error', message: 'ECS deployment ecs-svc/9876 SERVICE_DEPLOYMENT_FAILED: ECS deployment circuit breaker: task failed to start.' });
    const attrs = stores.logs[1]!.attributes as any;
    expect(attrs.detail.deploymentId).toBe('ecs-svc/9876');
    expect(attrs.aws.eventbridge).toMatchObject({ source: 'aws.ecs', 'detail-type': 'ECS Deployment State Change', resources: [arn] });
    expect(attrs.aws.eventbridge).not.toHaveProperty('detail');
  });

  it('maps CodeDeploy, CodePipeline, EC2 state and AWS Health events', async () => {
    const res = await post({
      events: [
        event('aws.codedeploy', 'CodeDeploy Deployment State-change Notification', { instanceGroupId: '9fd2fbef', region: 'us-west-2', application: 'storefront', deploymentId: 'd-123456789', state: 'SUCCESS', deploymentGroup: 'production' }),
        event('aws.codepipeline', 'CodePipeline Pipeline Execution State Change', { pipeline: 'release', version: '1', state: 'FAILED', 'execution-id': '01234567-0123-0123-0123-012345678901' }),
        event('aws.codepipeline', 'CodePipeline Stage Execution State Change', { pipeline: 'release', stage: 'Deploy', state: 'STARTED', 'execution-id': '01234567-0123-0123-0123-012345678901' }),
        event('aws.ec2', 'EC2 Instance State-change Notification', { 'instance-id': 'i-0abcd1111', state: 'running' }),
        event('aws.ec2', 'EC2 Instance State-change Notification', { 'instance-id': 'i-0abcd1111', state: 'pending' }),
        event('aws.health', 'AWS Health Event', {
          eventArn: 'arn:aws:health:us-west-2::event/ELASTICLOADBALANCING/AWS_ELASTICLOADBALANCING_OPERATIONAL_ISSUE/AWS_ELB_1',
          service: 'ELASTICLOADBALANCING',
          eventTypeCode: 'AWS_ELASTICLOADBALANCING_OPERATIONAL_ISSUE',
          eventTypeCategory: 'issue',
          statusCode: 'open',
          eventDescription: [{ language: 'en_US', latestDescription: 'Increased API error rates in us-west-2.' }],
          affectedEntities: [{ entityValue: 'arn:aws:elasticloadbalancing:us-west-2:111122223333:loadbalancer/app/web/1' }],
        }),
      ],
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: 6, changes: 4, invalid: 0 });
    expect(changes.map((c) => [c.kind, c.title, c.alertType])).toEqual([
      ['deployment', 'CodeDeploy storefront/production deployment success', 'success'],
      ['deployment', 'Pipeline release failed', 'error'],
      ['infrastructure', 'EC2 instance i-0abcd1111 running', 'success'],
      ['alert', 'AWS Health: AWS_ELASTICLOADBALANCING_OPERATIONAL_ISSUE', 'error'],
    ]);
    expect(changes[0]).toMatchObject({ service: 'storefront', dedupKey: 'aws:codedeploy:d-123456789:SUCCESS' });
    expect(changes[3]!.text).toContain('Increased API error rates');
    expect(stores.logs.map((l) => l.status)).toEqual(['info', 'error', 'info', 'info', 'info', 'error']);
    expect(stores.logs[4]).toMatchObject({ message: 'EC2 instance i-0abcd1111 is pending', host: 'i-0abcd1111', service: 'ec2' });
  });

  it('routes CloudTrail events delivered by EventBridge through the CloudTrail mapping', async () => {
    const res = await post([
      event('aws.s3', 'AWS API Call via CloudTrail', {
        eventVersion: '1.08',
        userIdentity: { type: 'IAMUser', arn: `arn:aws:iam::${ACCOUNT}:user/bob`, accountId: ACCOUNT, userName: 'bob' },
        eventTime: '2024-10-27T19:31:00Z',
        eventSource: 's3.amazonaws.com',
        eventName: 'CreateBucket',
        awsRegion: 'us-west-2',
        sourceIPAddress: '198.51.100.4',
        requestParameters: { bucketName: 'exports' },
        responseElements: null,
        eventID: '24ba271e-d595-4e66-a7fd-9c16cbf8abae',
        eventType: 'AwsApiCall',
      }),
      event('aws.ec2', 'AWS API Call via CloudTrail', { eventVersion: '1.08', eventSource: 'ec2.amazonaws.com', eventName: 'DescribeInstances', awsRegion: 'us-west-2', eventID: 'read-1', eventType: 'AwsApiCall', userIdentity: { type: 'IAMUser', userName: 'bob' } }),
    ]);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: 2, changes: 1 });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'infrastructure', title: 's3:CreateBucket exports by bob', author: 'bob', dedupKey: 'aws:cloudtrail:24ba271e-d595-4e66-a7fd-9c16cbf8abae', timestamp: Date.parse('2024-10-27T19:31:00Z') });
    expect(stores.logs.map((l) => l.source)).toEqual(['cloudtrail', 'cloudtrail']);
  });

  it('logs custom events, counts alarm state changes and accepts bare CloudTrail records', async () => {
    const res = await post([
      event('com.acme.orders', 'OrderFailed', { message: 'order 42 could not be charged', level: 'error', orderId: 42 }),
      event('aws.cloudwatch', 'CloudWatch Alarm State Change', {
        alarmName: 'ServerCpuTooHigh',
        configuration: { description: 'CPU above 50%' },
        previousState: { value: 'OK', reason: 'Threshold Crossed', timestamp: '2024-10-27T19:00:00.000+0000' },
        state: { value: 'ALARM', reason: 'Threshold Crossed: 1 out of the last 1 datapoints was greater than the threshold (50.0).', timestamp: '2024-10-27T19:30:00.989+0000' },
      }, { resources: [`arn:aws:cloudwatch:us-west-2:${ACCOUNT}:alarm:ServerCpuTooHigh`] }),
      { eventVersion: '1.09', eventSource: 'lambda.amazonaws.com', eventName: 'UpdateFunctionConfiguration20150331v2', awsRegion: 'us-west-2', eventID: 'bare-1', readOnly: false, managementEvent: true, eventType: 'AwsApiCall', recipientAccountId: ACCOUNT, userIdentity: { type: 'Root' }, requestParameters: { functionName: 'resize' } },
    ]);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ accepted: 3, changes: 2 });
    expect(stores.logs[0]).toMatchObject({ source: 'eventbridge', service: 'com.acme.orders', status: 'error', message: 'order 42 could not be charged', tags: { event_source: 'com.acme.orders', region: 'us-west-2', aws_account: ACCOUNT } });
    expect(changes.map((c) => [c.kind, c.title, c.alertType])).toEqual([
      ['alert', 'CloudWatch alarm ServerCpuTooHigh: OK → ALARM', 'error'],
      ['config', 'lambda:UpdateFunctionConfiguration20150331v2 resize by root', 'info'],
    ]);
    expect(changes[1]!.service).toBe('resize');

    const activity = await h.api('GET', '/aws/activity');
    const acct = activity.accounts.find((a: { awsAccountId: string }) => a.awsAccountId === ACCOUNT);
    expect(acct.alarms.count).toBeGreaterThanOrEqual(1);
    expect(acct.events.count).toBeGreaterThanOrEqual(2);
    expect(acct.regions).toContain('us-west-2');
  });

  it('rejects payloads without events and requests without a key', async () => {
    const res = await post([{ hello: 'world' }, 'text']);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: expect.stringContaining('not an EventBridge event'), accepted: 0, changes: 0, invalid: 2, errors: expect.any(Array) });

    const notJson = await h.send('POST', '/aws/events', 'nope', { key: null, headers: { 'x-opsvorn-key': h.key, 'content-type': 'application/json' } });
    expect(notJson.statusCode).toBe(400);
    expect(notJson.json().error).toContain('Body is not JSON');

    const partial = await post([{ nope: true }, event('com.acme', 'Ping', {})]);
    expect(partial.statusCode).toBe(202);
    expect(partial.json()).toMatchObject({ accepted: 1, invalid: 1 });

    const anonymous = await post(event('com.acme', 'Ping', {}), null);
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error).toContain('Missing API key');
    expect(stores.logs).toHaveLength(1);
  });
});
