/**
 * `scripts/aws-sim.ts` simulates an AWS estate delivering to a running Opsvorn. `scripts/dev-aws.ts`
 * (the AWS dev server) and `scripts/demo-aws.ts` (`pnpm demo`) use it. It provides:
 *
 * - a fake AWS (`fake`, served on 127.0.0.1 by the caller: STS, CloudWatch, EC2 and the tagging
 *   API, checking SigV4) that accounts poll through their OpsvornIntegration role: "Acme production"
 *   and, optionally, "Acme sandbox", whose role expects another external ID, so it shows the error
 *   state;
 * - CloudWatch metric streams through Firehose: OpenTelemetry 1.0 from us-east-1 (EC2, ALB, RDS,
 *   SQS, DynamoDB, Lambda) and JSON from eu-west-1 (EC2, Lambda, SNS). EBS, ElastiCache and the NAT
 *   gateway are only polled;
 * - CloudWatch Logs through Firehose: three Lambda functions (Node JSON logs with Powertools, Python
 *   text logs with X-Ray, Node text logs with timeouts), an ECS service, VPC flow logs and CloudTrail;
 * - EventBridge events (ECS deployments, AWS Health, GuardDuty) and a CloudWatch alarm on the load
 *   balancer's 5XX count that SNS delivers, signed, to the "Storefront" service;
 * - an hour of history and a live loop. Every 20 minutes the orders database slows down for a few
 *   minutes: checkout-api errors and 5XXs climb, the orders queue backs up, the alarm fires and then
 *   recovers. checkout-api and the orders-api ECS service deploy every 40 minutes.
 */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { type Ctx, setSetting } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { AWS_DEFAULT_POLL_NAMESPACES } from '../src/shared/aws';
import { pollSettingKey } from '../src/telemetry/aws/poll';
import { awsExternalId } from '../src/telemetry/aws/session';
import { setSnsFetcher } from '../src/telemetry/aws/sns';
import { awsState } from '../src/telemetry/aws/state';
import { type FakeDatapoint, type FakeInstance, type FakeRegion, type FakeSeries, fakeAws, noise } from '../test/fixtures/aws/fake-aws';
import { selfSignedCertificate, type SnsMessage, signSnsMessage } from '../test/fixtures/aws/sns';
import { cat, nanos, otlp, pb } from '../test/intake-helpers';

type Json = Record<string, any>;
export type AwsSimApi = <T = Json>(method: string, url: string, body?: unknown) => Promise<T>;

export interface AwsStoryTarget {
  app: Pick<FastifyInstance, 'inject'>;
  ctx: Ctx;
  /** Calls /api/v1 as an admin. */
  api: AwsSimApi;
}

export interface AwsStoryOptions {
  /** The fake AWS's URL (`serveFakeAws(fake)`), used as the accounts' endpoint URL. */
  endpointUrl: string;
  /**
   * Give the accounts the fake poller user's access key. Without it they assume their role with
   * the Opsvorn server's own AWS credentials, which dev-aws points at the fake through the environment.
   */
  accountKeys?: boolean;
  /** Also add "Acme sandbox", whose role expects another external ID (the error state). */
  sandbox?: boolean;
  /** The service the CloudWatch alarm pages; a "Storefront" service is created when absent. */
  serviceId?: string;
  /** The ingest key Firehose and EventBridge deliver with; one is created when absent. */
  ingestToken?: string;
  /** Where live-loop failures are reported (default: console.error). */
  log?: (message: string) => void;
}

export interface AwsStorySeeded {
  /** Metric stream records, log events and EventBridge events of history delivered. */
  records: number;
  logs: number;
  events: number;
  /** Why the sandbox account's first poll failed ('' without a sandbox account). */
  sandbox: string;
}

export interface AwsStory {
  /** Opsvorn's id for "Acme production". */
  accountId: string;
  seeded: AwsStorySeeded;
  /** Starts delivering live data every 20 seconds. */
  start(): void;
  /** Stops the live loop and stops answering for SNS. */
  stop(): Promise<void>;
}

/** The Opsvorn being fed (set by seedAwsStory). */
let app: Pick<FastifyInstance, 'inject'>;
let ctx: Ctx;
let api: AwsSimApi;
let endpointUrl = '';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How often the live loop delivers. */
const LIVE_MS = 20 * SECOND;
/** A metric stream delivers a minute's datapoints about this long after the minute ends. */
const METRIC_LAG = 2 * MINUTE;
/** Log events reach Firehose this long after they are written. */
const LOG_LAG = 5 * SECOND;
/** CloudTrail delivers to CloudWatch Logs about this long after the call. */
const TRAIL_LAG = MINUTE;
const HISTORY = HOUR;

/** Opsvorn's own AWS account (the poller's IAM user) and the two accounts it monitors. */
export const OPSVORN_ACCOUNT = '999988887777';
export const PROD = '111122223333';
export const SANDBOX = '444455556666';
export const POLLER_KEY = 'AKIAFAKEDEVPOLLER001';
export const POLLER_SECRET = 'fakeDevPollerSecret/0000000000000000000001';
export const ROLE = (account: string) => `arn:aws:iam::${account}:role/OpsvornIntegration`;
const SANDBOX_EXTERNAL_ID = 'acme-sandbox-2023';
export const REGIONS = ['us-east-1', 'eu-west-1'];
const TOPIC = `arn:aws:sns:us-east-1:${PROD}:opsvorn-alarms`;
const LB = 'app/storefront-prod/50dc6c495c0c9188';
const TG = 'targetgroup/storefront-web/943f017f100becff';
export const ALARM = 'storefront-alb-5xx';
const ALARM_THRESHOLD = 25;

const START = Date.now();
const minuteOf = (t: number) => Math.floor(t / MINUTE) * MINUTE;
const START_MIN = minuteOf(START);
const HISTORY_FROM = START_MIN - HISTORY;

// ------------------------------------------------------------------ helpers

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const mod = (a: number, n: number) => ((a % n) + n) % n;
const round2 = (v: number) => Math.round(v * 100) / 100;
const iso = (t: number) => new Date(t).toISOString();
/** "2024-10-27T19:30:00Z", as CloudTrail and EventBridge write times. */
const isoSeconds = (t: number) => iso(t).replace(/\.\d{3}Z$/, 'Z');
/** "2024/10/27", the date prefix of Lambda log streams. */
const ymd = (t: number) => iso(t).slice(0, 10).replace(/-/g, '/');

/** Deterministic hex digits for a seed. */
function hexOf(seed: string, n: number): string {
  let out = '';
  for (let i = 0; out.length < n; i++) out += createHash('sha256').update(`${seed}#${i}`).digest('hex');
  return out.slice(0, n);
}
const digitsOf = (seed: string, n: number) => hexOf(seed, n).replace(/[a-f]/g, (c) => String(c.charCodeAt(0) % 10));
function uuidOf(seed: string): string {
  const h = hexOf(seed, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
/** An X-Ray trace id: "1-<epoch seconds in hex>-<96 bits>". */
const xrayId = (t: number, seed: string) => `1-${Math.floor(t / SECOND).toString(16).padStart(8, '0')}-${hexOf(seed, 24)}`;
/** A gentle 90-minute traffic wave, so an hour of history is not flat. */
const traffic = (t: number) => 1 + 0.22 * Math.sin((2 * Math.PI * t) / (90 * MINUTE));
/** Multiplicative jitter of ±amount. */
const jit = (seed: string, t: number, amount: number) => 1 + amount * (2 * noise(seed, t) - 1);
/** Calls fn for each origin + k·period in [from, to). */
function each(from: number, to: number, origin: number, period: number, fn: (t: number, k: number) => void): void {
  for (let k = Math.ceil((from - origin) / period); origin + k * period < to; k++) fn(origin + k * period, k);
}

// ------------------------------------------------------------------ the story

/**
 * Every 20 minutes the orders database slows down: checkout-api fails more, the load balancer
 * returns 5XXs, the orders queue backs up and the 5XX alarm fires. The first incident is under way
 * when the script starts, so its alarm fires within the first minute and a half.
 */
export const INCIDENT_EVERY = 20 * MINUTE;
export const FIRST_INCIDENT = START_MIN - MINUTE;
/** Time since the latest incident began, in [−1 min, 19 min). */
const into = (t: number) => mod(t - FIRST_INCIDENT + MINUTE, INCIDENT_EVERY) - MINUTE;
/** How bad the incident is (0–1): it ramps up over two minutes, holds, and clears within a minute. */
const incidentAt = (t: number) => clamp(Math.min((into(t) + MINUTE) / (2 * MINUTE), (6 * MINUTE - into(t)) / MINUTE), 0, 1);
/** The incident level of the minute starting at m. */
const inc = (m: number) => incidentAt(m + 30 * SECOND);
/** The orders queue backlog (0–1): it grows during the incident and drains over five minutes after it. */
function backlog(t: number): number {
  const x = into(t);
  if (x < 0) return 0;
  if (x < 6 * MINUTE) return x / (6 * MINUTE);
  return x < 11 * MINUTE ? 1 - (x - 6 * MINUTE) / (5 * MINUTE) : 0;
}
/** The alarm evaluates closed one-minute periods, so it trails the 5XXs. */
const alarmFiring = (t: number) => into(t) >= 2.25 * MINUTE && into(t) < 7.25 * MINUTE;

const DEPLOY_EVERY = 40 * MINUTE;
const CHECKOUT_DEPLOYS_FROM = START_MIN - 44 * MINUTE;
const ECS_DEPLOYS_FROM = START_MIN - 27 * MINUTE;
const checkoutDeploy = (t: number) => Math.floor((t - CHECKOUT_DEPLOYS_FROM) / DEPLOY_EVERY);
const ecsDeploy = (t: number) => Math.floor((t - ECS_DEPLOYS_FROM) / DEPLOY_EVERY);

// ------------------------------------------------------------------ metrics

/** A minute's statistics, as a metric stream sends them (with p99 where the stream asks for it). */
interface Stat extends FakeDatapoint {
  p99?: number;
}
const single = (v: number): Stat => ({ count: 1, sum: v, min: v, max: v });
const events = (n: number): Stat | null => (n > 0 ? { count: n, sum: n, min: 1, max: 1 } : null);
function spread(n: number, avg: number, min: number, max: number, p99?: number): Stat | null {
  if (!(n > 0)) return null;
  const hi = Math.max(max, avg);
  return { count: n, sum: n * avg, min: Math.min(min, avg), max: hi, ...(p99 === undefined ? {} : { p99: clamp(p99, avg, hi) }) };
}

interface MetricDef {
  region: string;
  /** How Opsvorn gets it: the OpenTelemetry stream (us-east-1), the JSON stream (eu-west-1) or only by polling. */
  via: 'otel' | 'json' | 'poll';
  namespace: string;
  metricName: string;
  dimensions: Record<string, string>;
  /** The CloudWatch unit. */
  unit: string;
  /** The statistics of the minute starting at m. */
  at: (m: number) => Stat | null;
}
const METRICS: MetricDef[] = [];
const streamOf = (region: string): MetricDef['via'] => (region === 'us-east-1' ? 'otel' : 'json');
/** Adds the metrics of one resource. */
function resource(region: string, via: MetricDef['via'], namespace: string, dimensions: Record<string, string>, metrics: Array<[string, string, (m: number) => Stat | null]>) {
  for (const [metricName, unit, at] of metrics) METRICS.push({ region, via, namespace, metricName, dimensions, unit, at });
}

interface Ec2Instance {
  id: string;
  name: string;
  region: string;
  az: string;
  type: string;
  arm?: boolean;
  ip: string;
  publicIp?: string;
  /** Average CPU %. */
  cpu: number;
  service: string;
  team: string;
  stopped?: boolean;
  /** How long ago it was launched. */
  age: number;
}
const INSTANCES: Ec2Instance[] = [
  { id: 'i-0c7e5f2a9b3d41e01', name: 'storefront-web-1', region: 'us-east-1', az: 'us-east-1a', type: 'm6i.large', ip: '10.20.1.11', cpu: 34, service: 'storefront', team: 'web', age: 9 * DAY },
  { id: 'i-0c7e5f2a9b3d41e02', name: 'storefront-web-2', region: 'us-east-1', az: 'us-east-1b', type: 'm6i.large', ip: '10.20.2.12', cpu: 31, service: 'storefront', team: 'web', age: 9 * DAY },
  { id: 'i-07f3a9c2d1e8b6a40', name: 'orders-worker-1', region: 'us-east-1', az: 'us-east-1a', type: 'c6g.xlarge', arm: true, ip: '10.20.1.40', cpu: 22, service: 'orders', team: 'orders', age: 23 * DAY },
  { id: 'i-0d4c3b2a1f0e9d8c7', name: 'orders-worker-2', region: 'us-east-1', az: 'us-east-1b', type: 'c6g.xlarge', arm: true, ip: '10.20.2.41', cpu: 0, service: 'orders', team: 'orders', stopped: true, age: 23 * DAY },
  { id: 'i-0a9b8c7d6e5f40312', name: 'bastion', region: 'us-east-1', az: 'us-east-1a', type: 't3.micro', ip: '10.20.0.5', publicIp: '54.211.38.102', cpu: 2, service: 'bastion', team: 'platform', age: 140 * DAY },
  { id: 'i-0e2d4c6b8a1f3e5d7', name: 'storefront-web-eu-1', region: 'eu-west-1', az: 'eu-west-1a', type: 'm6i.large', ip: '10.30.1.21', cpu: 26, service: 'storefront', team: 'web', age: 9 * DAY },
];
const instanceLoad = (i: Ec2Instance, m: number) =>
  i.service === 'storefront' ? traffic(m) * (1 + 0.6 * inc(m)) : i.service === 'orders' ? 1 + 1.1 * backlog(m + 30 * SECOND) : 1;

for (const i of INSTANCES.filter((x) => !x.stopped)) {
  const net = i.service === 'storefront' ? 2.2e7 : i.service === 'orders' ? 6e6 : 4e4;
  const disk = i.service === 'storefront' ? 1.5e6 : i.service === 'orders' ? 3e6 : 1e4;
  const load = (m: number) => instanceLoad(i, m);
  resource(i.region, streamOf(i.region), 'AWS/EC2', { InstanceId: i.id }, [
    ['CPUUtilization', 'Percent', (m) => single(round2(clamp(i.cpu * load(m) * jit(`${i.id}:cpu`, m, 0.12), 0.3, 99)))],
    ['NetworkIn', 'Bytes', (m) => single(Math.round(net * load(m) * jit(`${i.id}:in`, m, 0.1)))],
    ['NetworkOut', 'Bytes', (m) => single(Math.round(net * (i.service === 'storefront' ? 1.6 : 0.8) * load(m) * jit(`${i.id}:out`, m, 0.1)))],
    ['NetworkPacketsIn', 'Count', (m) => single(Math.round((net / 900) * load(m) * jit(`${i.id}:packets`, m, 0.1)))],
    ['EBSReadBytes', 'Bytes', (m) => single(Math.round(disk * load(m) * jit(`${i.id}:read`, m, 0.25)))],
    ['EBSWriteBytes', 'Bytes', (m) => single(Math.round(disk * 2.6 * load(m) * jit(`${i.id}:write`, m, 0.25)))],
    ['StatusCheckFailed', 'Count', () => single(0)],
  ]);
}

const albRequests = (m: number) => Math.round(1800 * traffic(m) * jit('alb', m, 0.08));
const alb4xx = (m: number) => Math.round(albRequests(m) * 0.018 * jit('alb:4xx', m, 0.3));
const alb5xx = (m: number) => Math.round(albRequests(m) * (0.0006 + 0.04 * inc(m)) * jit('alb:5xx', m, 0.15));
const elb5xx = (m: number) => Math.round(3 * inc(m) * jit('alb:elb5xx', m, 0.5));
const albLatency = (m: number) => 0.085 * (1 + 3 * inc(m)) * jit('alb:latency', m, 0.1);
resource('us-east-1', 'otel', 'AWS/ApplicationELB', { LoadBalancer: LB }, [
  ['RequestCount', 'Count', (m) => events(albRequests(m))],
  ['HTTPCode_Target_2XX_Count', 'Count', (m) => events(albRequests(m) - alb4xx(m) - alb5xx(m) - elb5xx(m))],
  ['HTTPCode_Target_4XX_Count', 'Count', (m) => events(alb4xx(m))],
  ['HTTPCode_Target_5XX_Count', 'Count', (m) => events(alb5xx(m))],
  ['HTTPCode_ELB_5XX_Count', 'Count', (m) => events(elb5xx(m))],
  ['TargetResponseTime', 'Seconds', (m) => spread(albRequests(m), albLatency(m), 0.004, albLatency(m) * 9, albLatency(m) * 4.6)],
  ['ActiveConnectionCount', 'Count', (m) => events(Math.round(albRequests(m) * 0.42))],
  ['NewConnectionCount', 'Count', (m) => events(Math.round(albRequests(m) * 0.18))],
  ['ProcessedBytes', 'Bytes', (m) => single(Math.round(albRequests(m) * 24_000 * jit('alb:bytes', m, 0.1)))],
]);
resource('us-east-1', 'otel', 'AWS/ApplicationELB', { LoadBalancer: LB, TargetGroup: TG }, [
  ['HealthyHostCount', 'Count', (m) => single(inc(m) > 0.8 ? 1 : 2)],
  ['UnHealthyHostCount', 'Count', (m) => single(inc(m) > 0.8 ? 1 : 0)],
]);

resource('us-east-1', 'otel', 'AWS/RDS', { DBInstanceIdentifier: 'orders-db' }, [
  ['CPUUtilization', 'Percent', (m) => single(round2(clamp(28 * traffic(m) * (1 + 1.9 * inc(m)) * jit('rds:cpu', m, 0.08), 1, 99)))],
  ['DatabaseConnections', 'Count', (m) => single(Math.round(42 * traffic(m) + 110 * inc(m)))],
  ['ReadLatency', 'Seconds', (m) => single(0.0012 * (1 + 14 * inc(m)) * jit('rds:read-latency', m, 0.15))],
  ['WriteLatency', 'Seconds', (m) => single(0.0021 * (1 + 9 * inc(m)) * jit('rds:write-latency', m, 0.15))],
  ['ReadIOPS', 'Count/Second', (m) => single(round2(420 * traffic(m) * (1 + 2.5 * inc(m)) * jit('rds:read-iops', m, 0.1)))],
  ['WriteIOPS', 'Count/Second', (m) => single(round2(160 * traffic(m) * (1 + 1.2 * inc(m)) * jit('rds:write-iops', m, 0.1)))],
  ['FreeStorageSpace', 'Bytes', (m) => single(Math.round(412e9 - ((m - HISTORY_FROM) / MINUTE) * 1.8e6))],
  ['FreeableMemory', 'Bytes', (m) => single(Math.round(6.1e9 * (1 - 0.12 * inc(m)) * jit('rds:memory', m, 0.01)))],
]);

/** Messages waiting at the end of the minute. */
const queueVisible = (m: number) => Math.round(3 + 380 * backlog(m + MINUTE));
const queueSent = (m: number) => Math.round(240 * traffic(m) * jit('sqs:sent', m, 0.1));
const queueReceived = (m: number) => Math.max(0, queueSent(m) - (queueVisible(m) - queueVisible(m - MINUTE)));
resource('us-east-1', 'otel', 'AWS/SQS', { QueueName: 'orders-queue' }, [
  ['NumberOfMessagesSent', 'Count', (m) => events(queueSent(m))],
  ['NumberOfMessagesReceived', 'Count', (m) => events(queueReceived(m))],
  ['NumberOfMessagesDeleted', 'Count', (m) => events(Math.round(queueReceived(m) * 0.99))],
  ['ApproximateNumberOfMessagesVisible', 'Count', (m) => single(queueVisible(m))],
  ['ApproximateAgeOfOldestMessage', 'Seconds', (m) => single(Math.round(4 + 410 * backlog(m + MINUTE)))],
]);
const jobs = (m: number) => Math.round(12 * traffic(m) * jit('sqs:jobs', m, 0.3));
resource('us-east-1', 'otel', 'AWS/SQS', { QueueName: 'image-jobs' }, [
  ['NumberOfMessagesSent', 'Count', (m) => events(jobs(m))],
  ['NumberOfMessagesReceived', 'Count', (m) => events(jobs(m))],
  ['NumberOfMessagesDeleted', 'Count', (m) => events(jobs(m))],
  ['ApproximateNumberOfMessagesVisible', 'Count', (m) => single(Math.floor(3 * noise('sqs:jobs:visible', m)))],
  ['ApproximateAgeOfOldestMessage', 'Seconds', (m) => single(1 + Math.floor(3 * noise('sqs:jobs:age', m)))],
]);

const ddbReads = (m: number) => Math.round(950 * traffic(m) * jit('ddb:reads', m, 0.08));
const ddbWrites = (m: number) => Math.round(210 * traffic(m) * jit('ddb:writes', m, 0.1));
resource('us-east-1', 'otel', 'AWS/DynamoDB', { TableName: 'sessions' }, [
  ['ConsumedReadCapacityUnits', 'Count', (m) => (ddbReads(m) > 0 ? { count: ddbReads(m), sum: round2(ddbReads(m) * 0.62), min: 0.5, max: 4 } : null)],
  ['ConsumedWriteCapacityUnits', 'Count', (m) => (ddbWrites(m) > 0 ? { count: ddbWrites(m), sum: round2(ddbWrites(m) * 1.1), min: 1, max: 4 } : null)],
]);
resource('us-east-1', 'otel', 'AWS/DynamoDB', { TableName: 'sessions', Operation: 'GetItem' }, [
  ['SuccessfulRequestLatency', 'Milliseconds', (m) => spread(ddbReads(m), round2(3.1 * jit('ddb:get', m, 0.1)), 1.2, 22, 9.4)],
]);
resource('us-east-1', 'otel', 'AWS/DynamoDB', { TableName: 'sessions', Operation: 'PutItem' }, [
  ['SuccessfulRequestLatency', 'Milliseconds', (m) => spread(ddbWrites(m), round2(5.4 * jit('ddb:put', m, 0.1)), 2.1, 31, 14.2)],
]);

// eu-west-1 streams JSON: an edge function and a notifications topic (the EC2 instance is above).
const edgeCalls = (m: number) => Math.round(260 * traffic(m) * jit('edge', m, 0.08));
const edgeErrors = (m: number) => (noise('edge:errors', m) < 0.4 ? 1 : 0);
resource('eu-west-1', 'json', 'AWS/Lambda', { FunctionName: 'edge-auth' }, [
  ['Invocations', 'Count', (m) => events(edgeCalls(m))],
  ['Errors', 'Count', (m) => ({ count: edgeCalls(m), sum: edgeErrors(m), min: 0, max: edgeErrors(m) })],
  ['Duration', 'Milliseconds', (m) => spread(edgeCalls(m), round2(18 * jit('edge:duration', m, 0.12)), 4.1, round2(140 * jit('edge:max', m, 0.3)), round2(61 * jit('edge:p99', m, 0.15)))],
  ['ConcurrentExecutions', 'Count', (m) => single(1 + Math.floor(2 * noise('edge:concurrency', m)))],
]);
const published = (m: number) => Math.round(45 * traffic(m) * jit('sns', m, 0.2));
const undelivered = (m: number) => (noise('sns:failed', m) < 0.15 ? 1 : 0);
resource('eu-west-1', 'json', 'AWS/SNS', { TopicName: 'eu-notifications' }, [
  ['NumberOfMessagesPublished', 'Count', (m) => events(published(m))],
  ['NumberOfNotificationsDelivered', 'Count', (m) => events(published(m) * 2 - undelivered(m))],
  ['NumberOfNotificationsFailed', 'Count', (m) => events(undelivered(m))],
  ['PublishSize', 'Bytes', (m) => spread(published(m), Math.round(1400 * jit('sns:size', m, 0.1)), 380, 4100)],
]);

// Only polled: no metric stream includes these namespaces.
const VOLUMES = [
  { id: 'vol-0a1b2c3d4e5f60001', instance: 'i-0c7e5f2a9b3d41e01' },
  { id: 'vol-0a1b2c3d4e5f60002', instance: 'i-0c7e5f2a9b3d41e02' },
  { id: 'vol-0a1b2c3d4e5f60003', instance: 'i-07f3a9c2d1e8b6a40' },
  { id: 'vol-0e1f2a3b4c5d60004', instance: 'i-0e2d4c6b8a1f3e5d7' },
];
for (const v of VOLUMES) {
  const i = INSTANCES.find((x) => x.id === v.instance)!;
  const reads = (m: number) => Math.round(900 * instanceLoad(i, m) * jit(`${v.id}:reads`, m, 0.2));
  const writes = (m: number) => Math.round(2400 * instanceLoad(i, m) * jit(`${v.id}:writes`, m, 0.2));
  resource(i.region, 'poll', 'AWS/EBS', { VolumeId: v.id }, [
    ['VolumeReadOps', 'Count', (m) => single(reads(m))],
    ['VolumeWriteOps', 'Count', (m) => single(writes(m))],
    ['VolumeReadBytes', 'Bytes', (m) => spread(reads(m), 16_384, 4096, 262_144)],
    ['VolumeWriteBytes', 'Bytes', (m) => spread(writes(m), 12_288, 4096, 131_072)],
    ['VolumeQueueLength', 'Count', (m) => single(round2(0.04 * instanceLoad(i, m) * jit(`${v.id}:queue`, m, 0.3)))],
  ]);
}
resource('us-east-1', 'poll', 'AWS/ElastiCache', { CacheClusterId: 'sessions-cache-001', CacheNodeId: '0001' }, [
  ['CPUUtilization', 'Percent', (m) => single(round2(6 * traffic(m) * jit('cache:cpu', m, 0.1)))],
  ['EngineCPUUtilization', 'Percent', (m) => single(round2(11 * traffic(m) * jit('cache:engine', m, 0.1)))],
  ['CurrConnections', 'Count', (m) => single(Math.round(180 * traffic(m) * jit('cache:connections', m, 0.05)))],
  ['CacheHits', 'Count', (m) => single(Math.round(5200 * traffic(m) * jit('cache:hits', m, 0.08)))],
  ['CacheMisses', 'Count', (m) => single(Math.round(140 * traffic(m) * jit('cache:misses', m, 0.2)))],
]);
resource('us-east-1', 'poll', 'AWS/NATGateway', { NatGatewayId: 'nat-0f1e2d3c4b5a69788' }, [
  ['BytesOutToDestination', 'Bytes', (m) => single(Math.round(3.1e7 * traffic(m) * jit('nat:out', m, 0.15)))],
  ['BytesInFromDestination', 'Bytes', (m) => single(Math.round(9.4e7 * traffic(m) * jit('nat:in', m, 0.15)))],
  ['ActiveConnectionCount', 'Count', (m) => single(Math.round(1450 * traffic(m) * jit('nat:connections', m, 0.1)))],
  ['ErrorPortAllocation', 'Count', () => single(0)],
  ['PacketsDropCount', 'Count', (m) => single(noise('nat:drops', m) < 0.1 ? 2 : 0)],
]);
resource('us-east-1', 'otel', 'AWS/ECS', { ClusterName: 'prod', ServiceName: 'orders-api' }, [
  ['CPUUtilization', 'Percent', (m) => spread(2, round2(31 * traffic(m) * (1 + 0.7 * inc(m)) * jit('ecs:cpu', m, 0.1)), 12, 88)],
  ['MemoryUtilization', 'Percent', (m) => spread(2, round2(54 + 9 * inc(m) + 2 * noise('ecs:memory', m)), 41, 79)],
]);

// ------------------------------------------------------------------ Lambda

interface LogLine {
  t: number;
  message: string;
}
interface Invocation {
  requestId: string;
  start: number;
  /** Milliseconds. */
  duration: number;
  failed: boolean;
  stream: string;
  lines: LogLine[];
}
interface LambdaFn {
  name: string;
  /** Concurrent execution environments. */
  envs: number;
  invocations: (m: number) => Invocation[];
}

const fnArn = (name: string, region = 'us-east-1') => `arn:aws:lambda:${region}:${PROD}:function:${name}`;
const runtimeArn = (version: string) => `arn:aws:lambda:us-east-1::runtime:${hexOf(`runtime|${version}`, 64)}`;
const report = (inv: { requestId: string; duration: number; memory: number; used: number; init?: number }) =>
  `REPORT RequestId: ${inv.requestId}\tDuration: ${inv.duration.toFixed(2)} ms\tBilled Duration: ${Math.ceil(inv.duration)} ms\tMemory Size: ${inv.memory} MB\tMax Memory Used: ${inv.used} MB\t${inv.init === undefined ? '' : `Init Duration: ${inv.init.toFixed(2)} ms\t`}`;

/**
 * The execution environment serving slot `env` of a function in minute m. Lambda replaces
 * environments every so often (staggered, every `recycle` minutes here) and on every deploy; each
 * environment writes to its own log stream.
 */
function environment(fn: string, env: number, envs: number, recycle: number, m: number, deploy?: { index: number; at: number }) {
  const offset = env * Math.floor(recycle / envs);
  const gen = Math.floor((Math.floor(m / MINUTE) + offset) / recycle);
  const since = Math.max((gen * recycle - offset) * MINUTE, deploy?.at ?? -Infinity);
  const id = deploy ? `${deploy.index}.${gen}` : `${gen}`;
  return { id, stream: `${ymd(since)}/[$LATEST]${hexOf(`${fn}|${env}|${id}`, 32)}` };
}
/** Spreads n invocations over the minute starting at m. */
const startOf = (seed: string, m: number, i: number, n: number) => m + Math.floor(((i + 0.8 * noise(seed, 1)) / n) * MINUTE);

/** checkout-api: Node.js 20 with JSON logs and Powertools; fails while the orders database struggles. */
const CHECKOUT: LambdaFn = {
  name: 'checkout-api',
  envs: 3,
  invocations: (m) => {
    const deployAt = (t: number) => ({ index: checkoutDeploy(t), at: CHECKOUT_DEPLOYS_FROM + checkoutDeploy(t) * DEPLOY_EVERY });
    const n = Math.round(27 * traffic(m) * (0.9 + 0.2 * noise('checkout:n', m)));
    const out: Invocation[] = [];
    for (let i = 0; i < n; i++) {
      const seed = `checkout|${m}|${i}`;
      const start = startOf(seed, m, i, n);
      const env = environment('checkout-api', i % 3, 3, 47, m, deployAt(m));
      const cold = i < 3 && env.id !== environment('checkout-api', i % 3, 3, 47, m - MINUTE, deployAt(m - MINUTE)).id;
      const failed = noise(seed, 2) < 0.008 + 0.09 * inc(m);
      const duration = round2(failed ? 2800 + 500 * noise(seed, 3) : 120 * (1 + 0.6 * noise(seed, 3)) + 900 * inc(m) * (0.5 + noise(seed, 4)));
      const init = cold ? round2(170 + 90 * noise(seed, 5)) : undefined;
      const requestId = uuidOf(seed);
      const trace = xrayId(start, seed);
      const tracing = { spanId: hexOf(`${seed}|span`, 16), type: 'X-Amzn-Trace-Id', value: `Root=${trace};Parent=${hexOf(`${seed}|parent`, 16)};Sampled=1` };
      const status = failed ? 'error' : 'success';
      const platform = (t: number, type: string, record: Json): LogLine => ({ t, message: JSON.stringify({ time: iso(t), type: `platform.${type}`, record }) });
      const log = (t: number, level: string, message: string, extra: Json): LogLine => ({
        t,
        message: JSON.stringify({
          level,
          message,
          timestamp: iso(t),
          service: 'checkout-api',
          cold_start: cold,
          function_name: 'checkout-api',
          function_memory_size: 512,
          function_arn: fnArn('checkout-api'),
          function_request_id: requestId,
          xray_trace_id: trace,
          ...extra,
        }),
      });
      const end = start + duration;
      const lines: LogLine[] = [];
      if (init !== undefined) {
        lines.push(
          platform(start - init - 4, 'initStart', {
            initializationType: 'on-demand',
            phase: 'init',
            runtimeVersion: 'nodejs:20.v32',
            runtimeVersionArn: runtimeArn('nodejs:20.v32'),
            functionName: 'checkout-api',
            functionVersion: '$LATEST',
          }),
        );
      }
      lines.push(platform(start, 'start', { requestId, version: '$LATEST', tracing }));
      lines.push(log(start + 2, 'INFO', 'Checkout started', { cart_items: 1 + Math.floor(5 * noise(seed, 6)), customer_tier: noise(seed, 7) < 0.2 ? 'plus' : 'standard' }));
      if (failed) {
        const reason = 'orders-db did not answer within 1500 ms (2 attempts)';
        lines.push(log(start + 1503, 'WARN', 'orders-db query timed out, retrying', { attempt: 1, timeout_ms: 1500 }));
        lines.push({
          t: end - 1,
          message: JSON.stringify({
            timestamp: iso(end - 1),
            level: 'ERROR',
            requestId,
            message: 'Invoke Error',
            errorType: 'OrdersApiError',
            errorMessage: reason,
            stackTrace: [`OrdersApiError: ${reason}`, '    at placeOrder (/var/task/index.js:84:11)', '    at async Runtime.handler (/var/task/index.js:27:19)'],
          }),
        });
      } else {
        if (duration > 600) lines.push(log(end - 40, 'WARN', 'Slow query on orders-db', { query: 'insert_order', duration_ms: Math.round(duration * 0.7) }));
        lines.push(log(end - 2, 'INFO', 'Order placed', { order_id: `ord_${hexOf(`${seed}|order`, 12)}`, amount: round2(20 + 180 * noise(seed, 8)), currency: 'USD' }));
      }
      lines.push(
        platform(end, 'runtimeDone', {
          requestId,
          status,
          ...(failed ? { errorType: 'OrdersApiError' } : {}),
          tracing,
          spans: [{ name: 'responseLatency', start: iso(end - 1), durationMs: 0.82 }],
          metrics: { durationMs: duration, producedBytes: failed ? 0 : 412 },
        }),
      );
      const metrics = { durationMs: duration, billedDurationMs: Math.ceil(duration), memorySizeMB: 512, maxMemoryUsedMB: Math.round(84 + 30 * noise(seed, 9)), ...(init === undefined ? {} : { initDurationMs: init }) };
      lines.push(platform(end + 1, 'report', { requestId, metrics, tracing, status }));
      out.push({ requestId, start, duration, failed, stream: env.stream, lines });
    }
    return out;
  },
};

/** image-resize: Python 3.12 with text logs and X-Ray; now and then an event without Records. */
const IMAGE_RESIZE: LambdaFn = {
  name: 'image-resize',
  envs: 2,
  invocations: (m) => {
    const n = Math.max(1, Math.round(12 * traffic(m) * jit('image:n', m, 0.3)));
    const out: Invocation[] = [];
    for (let i = 0; i < n; i++) {
      const seed = `image|${m}|${i}`;
      const start = startOf(seed, m, i, n);
      const env = environment('image-resize', i % 2, 2, 9, m);
      const cold = i < 2 && env.id !== environment('image-resize', i % 2, 2, 9, m - MINUTE).id;
      const failed = noise(seed, 2) < 0.03;
      const duration = round2(failed ? 3 + 5 * noise(seed, 3) : 180 + 420 * noise(seed, 3));
      const init = cold ? round2(380 + 140 * noise(seed, 4)) : undefined;
      const requestId = uuidOf(seed);
      const key = `uploads/${ymd(m)}/IMG_${digitsOf(`${seed}|key`, 4)}.jpg`;
      const end = start + duration;
      const lines: LogLine[] = [];
      if (init !== undefined) lines.push({ t: start - init - 3, message: `INIT_START Runtime Version: python:3.12.v38\tRuntime Version ARN: ${runtimeArn('python:3.12.v38')}\n` });
      lines.push({ t: start, message: `START RequestId: ${requestId} Version: $LATEST\n` });
      if (failed) {
        lines.push({ t: end - 1, message: `[ERROR] KeyError: 'Records'\nTraceback (most recent call last):\n  File "/var/task/handler.py", line 18, in handler\n    for record in event["Records"]:\n` });
      } else {
        lines.push({ t: start + 1, message: `[INFO]\t${iso(start + 1)}\t${requestId}\tResizing s3://acme-media-uploads/${key} (${(0.8 + 3 * noise(seed, 5)).toFixed(1)} MB) to 3 sizes\n` });
        lines.push({ t: end - 1, message: `[INFO]\t${iso(end - 1)}\t${requestId}\tWrote 3 thumbnails to s3://acme-media-thumbs/${key.slice(8)} in ${Math.round(duration - 6)} ms\n` });
      }
      lines.push({ t: end, message: `END RequestId: ${requestId}\n` });
      const xray = `XRAY TraceId: ${xrayId(start, seed)}\tSegmentId: ${hexOf(`${seed}|segment`, 16)}\tSampled: true\t\n`;
      lines.push({ t: end, message: `${report({ requestId, duration, memory: 1024, used: Math.round(140 + 60 * noise(seed, 6)), init })}\n${xray}` });
      out.push({ requestId, start, duration, failed, stream: env.stream, lines });
    }
    return out;
  },
};

/** sync-inventory: Node.js 18 with text logs, every other minute; the warehouse API sometimes hangs (a timeout) or resets the connection. */
const SYNC_INVENTORY: LambdaFn = {
  name: 'sync-inventory',
  envs: 1,
  invocations: (m) => {
    const k = Math.floor(m / MINUTE);
    if (mod(k, 2) !== 0) return [];
    const q = k / 2;
    // A timeout restarts the environment, so the run after it starts cold.
    const isCold = (x: number) => mod(x, 17) === 0 || mod(x, 10) === 4;
    let since = q;
    while (!isCold(since)) since--;
    const seed = `sync|${q}`;
    const start = m + 7 * SECOND + Math.floor(400 * noise(seed, 1));
    const timedOut = mod(q, 10) === 3;
    const failed = timedOut || noise(seed, 2) < 0.06;
    const duration = timedOut ? 15015.37 : round2(2200 + 1400 * noise(seed, 3));
    const init = isCold(q) ? round2(210 + 60 * noise(seed, 4)) : undefined;
    const requestId = uuidOf(seed);
    const line = (t: number, level: string, message: string): LogLine => ({ t, message: `${iso(t)}\t${requestId}\t${level}\t${message}\n` });
    const end = start + duration;
    const lines: LogLine[] = [];
    if (init !== undefined) lines.push({ t: start - init - 3, message: `INIT_START Runtime Version: nodejs:18.v41\tRuntime Version ARN: ${runtimeArn('nodejs:18.v41')}\n` });
    lines.push({ t: start, message: `START RequestId: ${requestId} Version: $LATEST\n` });
    lines.push(line(start + 3, 'INFO', 'Syncing stock levels from the warehouse API (page size 500)'));
    if (timedOut) {
      lines.push({ t: end - 1, message: `${iso(end - 1)} ${requestId} Task timed out after 15.02 seconds\n\n` });
    } else if (failed) {
      const url = 'https://wms.acme.internal/v2/stock?page=2';
      const error = {
        errorType: 'FetchError',
        errorMessage: `request to ${url} failed, reason: read ECONNRESET`,
        code: 'ECONNRESET',
        message: `request to ${url} failed, reason: read ECONNRESET`,
        type: 'system',
        errno: 'ECONNRESET',
        stack: [
          `FetchError: request to ${url} failed, reason: read ECONNRESET`,
          '    at ClientRequest.<anonymous> (/var/task/node_modules/node-fetch/lib/index.js:1505:11)',
          '    at ClientRequest.emit (node:events:517:28)',
          '    at TLSSocket.socketErrorListener (node:_http_client:501:9)',
        ],
      };
      lines.push(line(end - 1, 'ERROR', `Invoke Error \t${JSON.stringify(error)}`));
    } else {
      lines.push(line(end - 2, 'INFO', `Synced ${(1200 + Math.floor(150 * noise(seed, 5))).toLocaleString('en-US')} SKUs (${Math.floor(60 * noise(seed, 6))} changed) in 3 pages`));
    }
    lines.push({ t: end, message: `END RequestId: ${requestId}\n` });
    lines.push({ t: end, message: `${report({ requestId, duration, memory: 256, used: Math.round(92 + 12 * noise(seed, 7)), init })}${timedOut ? 'Status: timeout' : ''}\n` });
    const stream = `${ymd(since * 2 * MINUTE)}/[$LATEST]${hexOf(`sync-inventory|${since}`, 32)}`;
    return [{ requestId, start, duration: timedOut ? 15000 : duration, failed, stream, lines }];
  },
};

const FUNCTIONS = [CHECKOUT, IMAGE_RESIZE, SYNC_INVENTORY];
const lambdaMemo = new Map<string, Invocation[]>();
function invocations(fn: LambdaFn, m: number): Invocation[] {
  const key = `${fn.name}|${m}`;
  let out = lambdaMemo.get(key);
  if (!out) {
    if (lambdaMemo.size > 600) lambdaMemo.clear();
    out = fn.invocations(m);
    lambdaMemo.set(key, out);
  }
  return out;
}

for (const fn of FUNCTIONS) {
  const calls = (m: number) => invocations(fn, m);
  resource('us-east-1', 'otel', 'AWS/Lambda', { FunctionName: fn.name }, [
    ['Invocations', 'Count', (m) => events(calls(m).length)],
    [
      'Errors',
      'Count',
      (m) => {
        const c = calls(m);
        const failed = c.filter((x) => x.failed).length;
        return c.length ? { count: c.length, sum: failed, min: 0, max: failed ? 1 : 0 } : null;
      },
    ],
    ['Throttles', 'Count', (m) => (calls(m).length ? { count: calls(m).length, sum: 0, min: 0, max: 0 } : null)],
    [
      'Duration',
      'Milliseconds',
      (m) => {
        const d = calls(m)
          .map((x) => x.duration)
          .sort((a, b) => a - b);
        if (!d.length) return null;
        return spread(d.length, d.reduce((a, b) => a + b, 0) / d.length, d[0], d[d.length - 1], d[Math.ceil(0.99 * d.length) - 1]);
      },
    ],
    ['ConcurrentExecutions', 'Count', (m) => (calls(m).length ? single(Math.min(fn.envs, calls(m).length)) : null)],
  ]);
}

// ------------------------------------------------------------------ the fake AWS account

const arn = (service: string, region: string, resource: string) => `arn:aws:${service}:${region}:${PROD}:${resource}`;
const ECS_SERVICE_ARN = arn('ecs', 'us-east-1', 'service/prod/orders-api');
/** Resource tags (tag:GetResources). EC2 instances carry theirs in DescribeInstances. */
const TAGGED: Array<{ region: string; arn: string; tags: Record<string, string> }> = [
  ['us-east-1', arn('elasticloadbalancing', 'us-east-1', `loadbalancer/${LB}`), 'storefront', 'web'],
  ['us-east-1', arn('elasticloadbalancing', 'us-east-1', TG), 'storefront', 'web'],
  ['us-east-1', arn('rds', 'us-east-1', 'db:orders-db'), 'orders', 'orders'],
  ['us-east-1', arn('sqs', 'us-east-1', 'orders-queue'), 'orders', 'orders'],
  ['us-east-1', arn('sqs', 'us-east-1', 'image-jobs'), 'media-pipeline', 'media'],
  ['us-east-1', arn('dynamodb', 'us-east-1', 'table/sessions'), 'storefront', 'web'],
  ['us-east-1', arn('elasticache', 'us-east-1', 'cluster:sessions-cache-001'), 'storefront', 'web'],
  ['us-east-1', arn('ec2', 'us-east-1', 'natgateway/nat-0f1e2d3c4b5a69788'), 'network', 'platform'],
  ['us-east-1', fnArn('checkout-api'), 'checkout-api', 'payments'],
  ['us-east-1', fnArn('image-resize'), 'media-pipeline', 'media'],
  ['us-east-1', fnArn('sync-inventory'), 'inventory', 'orders'],
  ['us-east-1', ECS_SERVICE_ARN, 'orders-api', 'orders'],
  ['us-east-1', arn('logs', 'us-east-1', 'log-group:/ecs/orders-api'), 'orders-api', 'orders'],
  ['us-east-1', arn('logs', 'us-east-1', 'log-group:/aws/vpc/flow-logs'), 'network', 'platform'],
  ['eu-west-1', fnArn('edge-auth', 'eu-west-1'), 'edge-auth', 'platform'],
  ['eu-west-1', arn('sns', 'eu-west-1', 'eu-notifications'), 'notifications', 'platform'],
  ...VOLUMES.map((v): [string, string, string, string] => {
    const i = INSTANCES.find((x) => x.id === v.instance)!;
    return [i.region, arn('ec2', i.region, `volume/${v.id}`), i.service, i.team];
  }),
].map(([region, resourceArn, service, team]) => ({ region, arn: resourceArn, tags: { service, team, env: 'production' } }));

/** A metric's CloudWatch series: the minutes of a period, aggregated. */
function series(d: MetricDef): FakeSeries {
  return (start, seconds) => {
    let out: FakeDatapoint | null = null;
    for (let m = start; m < start + seconds * SECOND; m += MINUTE) {
      const s = d.at(m);
      if (!s) continue;
      out = out ? { count: out.count + s.count, sum: out.sum + s.sum, min: Math.min(out.min, s.min), max: Math.max(out.max, s.max) } : { count: s.count, sum: s.sum, min: s.min, max: s.max };
    }
    return out;
  };
}

const fakeInstance = (i: Ec2Instance): FakeInstance => ({
  id: i.id,
  type: i.type,
  az: i.az,
  state: i.stopped ? 'stopped' : 'running',
  tags: { Name: i.name, service: i.service, team: i.team, env: 'production' },
  architecture: i.arm ? 'arm64' : 'x86_64',
  privateIp: i.ip,
  ...(i.publicIp ? { publicIp: i.publicIp } : {}),
  launchTime: iso(minuteOf(START - i.age)),
  imageId: i.arm ? 'ami-0b4e1c6a59a3f8d27' : 'ami-0c02fb55956c7d316',
});

/** What the production account holds in each region: every metric (streamed ones too, as in CloudWatch), instances and tags. */
const fakeRegions = (): Record<string, FakeRegion> =>
  Object.fromEntries(
    REGIONS.map((region) => [
      region,
      {
        metrics: METRICS.filter((d) => d.region === region).map((d) => ({ namespace: d.namespace, metricName: d.metricName, dimensions: d.dimensions, value: series(d) })),
        instances: INSTANCES.filter((i) => i.region === region).map(fakeInstance),
        resources: Object.fromEntries(TAGGED.filter((r) => r.region === region).map((r) => [r.arn, r.tags])),
      },
    ]),
  );

// ------------------------------------------------------------------ CloudWatch Logs

interface LogEvent {
  group: string;
  stream: string;
  /** The CloudWatch Logs timestamp. */
  t: number;
  message: string;
}

/** Lambda log events of the invocations that ended in [from, to); an invocation's lines are delivered together. */
function lambdaEvents(from: number, to: number): LogEvent[] {
  const out: LogEvent[] = [];
  for (const fn of FUNCTIONS) {
    each(minuteOf(from - 30 * SECOND), to, 0, MINUTE, (m) => {
      for (const inv of invocations(fn, m)) {
        const last = inv.lines[inv.lines.length - 1].t;
        if (last < from || last >= to) continue;
        for (const l of inv.lines) out.push({ group: `/aws/lambda/${fn.name}`, stream: inv.stream, t: Math.floor(l.t), message: l.message });
      }
    });
  }
  return out;
}

const ECS_GROUP = '/ecs/orders-api';
const ECS_ROUTES = [
  { method: 'GET', route: '/orders/:id', status: 200, ms: 18, weight: 0.45 },
  { method: 'POST', route: '/orders', status: 201, ms: 46, weight: 0.25 },
  { method: 'GET', route: '/orders', status: 200, ms: 31, weight: 0.2 },
  { method: 'PATCH', route: '/orders/:id/status', status: 200, ms: 27, weight: 0.07 },
  { method: 'GET', route: '/healthz', status: 200, ms: 1, weight: 0.03 },
];
const ecsTask = (d: number, slot: number) => hexOf(`ecs|${d}|${slot}`, 32);

/** The orders-api ECS service (two Fargate tasks, pino JSON logs). After a deploy the new tasks take traffic once both are up. */
function ecsEvents(from: number, to: number): LogEvent[] {
  const out: LogEvent[] = [];
  const log = (d: number, slot: number, t: number, level: number, msg: string, fields: Json) => {
    const task = ecsTask(d, slot);
    const hostname = `ip-10-20-${1 + slot}-${16 + (parseInt(task.slice(0, 2), 16) % 200)}.ec2.internal`;
    out.push({ group: ECS_GROUP, stream: `orders-api/orders-api/${task}`, t, message: JSON.stringify({ level, time: t, pid: 1, hostname, msg, ...fields }) });
  };
  each(from - 65 * SECOND, to, ECS_DEPLOYS_FROM, DEPLOY_EVERY, (at, d) => {
    for (const [slot, delay] of [
      [0, 40 * SECOND],
      [1, 65 * SECOND],
    ]) {
      const t = at + delay;
      if (t >= from && t < to) log(d, slot, t, 30, 'server listening', { port: 8080, version: `1.${150 + d}.0`, task_definition: `orders-api:${150 + d}` });
    }
  });
  each(minuteOf(from), to, 0, MINUTE, (m) => {
    const n = Math.round(20 * traffic(m) * jit('ecs:n', m, 0.15));
    for (let i = 0; i < n; i++) {
      const seed = `ecs|${m}|${i}`;
      const t = startOf(seed, m, i, n);
      if (t < from || t >= to) continue;
      let r = noise(seed, 2);
      const route = ECS_ROUTES.find((x) => (r -= x.weight) < 0) ?? ECS_ROUTES[0];
      const failed = route.route !== '/healthz' && noise(seed, 3) < 0.3 * inc(m);
      const duration = failed ? 5000 + Math.round(40 * noise(seed, 4)) : Math.round(route.ms * (0.6 + noise(seed, 4)) * (1 + 6 * inc(m)));
      const fields = {
        method: route.method,
        path: route.route.replace(':id', `ord_${hexOf(`${seed}|order`, 12)}`),
        route: route.route,
        status: failed ? 503 : route.status,
        duration_ms: duration,
        trace_id: hexOf(`${seed}|trace`, 32),
      };
      const slot = noise(seed, 5) < 0.5 ? 0 : 1;
      if (failed) log(ecsDeploy(t - 65 * SECOND), slot, t, 50, 'request failed', { ...fields, err: { type: 'TimeoutError', message: 'connection pool exhausted: 20 of 20 connections to orders-db in use' } });
      else log(ecsDeploy(t - 65 * SECOND), slot, t, duration > 1000 ? 40 : 30, duration > 1000 ? 'slow request' : 'request completed', fields);
    }
  });
  return out;
}

const FLOW_GROUP = '/aws/vpc/flow-logs';
const WEB_ENI = 'eni-0a1b2c3d4e5f60789';
const BASTION_ENI = 'eni-0f9e8d7c6b5a40321';

/** VPC flow logs (version 2) of a web server and the bastion. A record covers a minute and arrives about 70 seconds after it starts. */
function flowEvents(from: number, to: number): LogEvent[] {
  const out: LogEvent[] = [];
  each(from - 70 * SECOND, to - 70 * SECOND, 0, MINUTE, (m) => {
    const record = (eni: string, src: string, dst: string, dport: number, packets: number, bytes: number, action: 'ACCEPT' | 'REJECT', seed: string) => {
      const sport = 32768 + Math.floor(28_000 * noise(`${seed}:port`, m));
      const message = `2 ${PROD} ${eni} ${src} ${dst} ${sport} ${dport} 6 ${packets} ${bytes} ${m / SECOND} ${m / SECOND + 60} ${action} OK`;
      out.push({ group: FLOW_GROUP, stream: `${eni}-all`, t: m, message });
    };
    const load = traffic(m) * (1 + 0.5 * inc(m));
    const scaled = (base: number, seed: string) => Math.max(1, Math.round(base * load * jit(seed, m, 0.2)));
    record(WEB_ENI, '10.20.1.11', '10.20.3.25', 5432, scaled(420, 'flow:pg:packets'), scaled(318_000, 'flow:pg:bytes'), 'ACCEPT', 'flow:pg');
    record(WEB_ENI, '10.20.1.11', '10.20.3.40', 6379, scaled(260, 'flow:redis:packets'), scaled(41_000, 'flow:redis:bytes'), 'ACCEPT', 'flow:redis');
    record(WEB_ENI, '10.20.1.11', '52.94.236.248', 443, scaled(180, 'flow:ddb:packets'), scaled(96_000, 'flow:ddb:bytes'), 'ACCEPT', 'flow:ddb');
    record(WEB_ENI, '10.20.0.36', '10.20.1.11', 8080, scaled(1900, 'flow:alb:packets'), scaled(2_400_000, 'flow:alb:bytes'), 'ACCEPT', 'flow:alb');
    if (noise('flow:office', m) < 0.3) record(BASTION_ENI, '203.0.113.24', '10.20.0.5', 22, 120 + Math.floor(90 * noise('flow:ssh', m)), 21_000 + Math.floor(9000 * noise('flow:ssh:bytes', m)), 'ACCEPT', 'flow:ssh');
    if (noise('flow:scan', m) < 0.8) record(BASTION_ENI, '185.220.101.47', '10.20.0.5', 22, 3, 180, 'REJECT', 'flow:scan');
    if (noise('flow:rdp', m) < 0.5) record(BASTION_ENI, '45.155.205.233', '10.20.0.5', 3389, 2, 104, 'REJECT', 'flow:rdp');
  });
  return out;
}

// ------------------------------------------------------------------ CloudTrail

const TRAIL_GROUP = `aws-cloudtrail-logs-${PROD}-8c1f2e7a`;
const TRAIL_STREAM = `${PROD}_CloudTrail_us-east-1`;
/** The role session the poller uses ("opsvorn-<account id prefix>"), known once the account exists. */
let opsvornSession = 'opsvorn-dev';

const TERRAFORM = { type: 'IAMUser', principalId: 'AIDAQZ5EXAMPLETFUSR01', arn: `arn:aws:iam::${PROD}:user/terraform`, accountId: PROD, accessKeyId: 'AKIAQZ5EXAMPLETF0001', userName: 'terraform' };
const roleSession = (role: string, session: string, path = '') => ({
  type: 'AssumedRole',
  principalId: `AROAQZ5${hexOf(role, 13).toUpperCase()}:${session}`,
  arn: `arn:aws:sts::${PROD}:assumed-role/${role}/${session}`,
  accountId: PROD,
  accessKeyId: `ASIAQZ5${hexOf(`${role}|${session}`, 13).toUpperCase()}`,
  sessionContext: {
    sessionIssuer: { type: 'Role', principalId: `AROAQZ5${hexOf(role, 13).toUpperCase()}`, arn: `arn:aws:iam::${PROD}:role/${path}${role}`, accountId: PROD, userName: role },
    attributes: { creationDate: isoSeconds(START_MIN - 2 * HOUR), mfaAuthenticated: 'false' },
  },
});
const GITHUB_ACTIONS = roleSession('github-actions-deploy', 'GitHubActions');
const ALICE = roleSession('AWSReservedSSO_AdministratorAccess_3c2f8e1d9b7a6c54', 'alice@acme.com', 'aws-reserved/sso.amazonaws.com/');
const LAMBDA_SERVICE = { type: 'AWSService', invokedBy: 'lambda.amazonaws.com' };
const CLI = 'aws-cli/2.15.30 Python/3.11.8 Darwin/23.4.0 exe/x86_64 prompt/off';
const TERRAFORM_AGENT = 'APN/1.0 HashiCorp/1.0 Terraform/1.9.5 (+https://www.terraform.io) terraform-provider-aws/5.68.0';
const ACTIONS_AGENT = 'aws-sdk-js/3.614.0 ua/2.0 os/linux#6.5.0-1025-azure lang/js md/nodejs#20.17.0 api/lambda#3.614.0';

interface TrailCall {
  t: number;
  source: string;
  name: string;
  who: Json;
  agent: string;
  ip: string;
  request: Json | null;
  response?: Json | null;
  readOnly: boolean;
}

/** API calls made in [from, to). */
function trailCalls(from: number, to: number): TrailCall[] {
  const out: TrailCall[] = [];
  const at = (t: number, call: Omit<TrailCall, 't'>) => {
    if (t >= from && t < to) out.push({ t, ...call });
  };
  at(START_MIN - 52 * MINUTE + 14 * SECOND, {
    source: 'rds',
    name: 'ModifyDBInstance',
    who: TERRAFORM,
    agent: TERRAFORM_AGENT,
    ip: '35.171.24.9',
    request: { dBInstanceIdentifier: 'orders-db', dBInstanceClass: 'db.r6g.xlarge', applyImmediately: false, allowMajorVersionUpgrade: false },
    response: { dBInstanceIdentifier: 'orders-db', dBInstanceClass: 'db.r6g.large', engine: 'postgres', dBInstanceStatus: 'available', pendingModifiedValues: { dBInstanceClass: 'db.r6g.xlarge' } },
    readOnly: false,
  });
  at(START_MIN - 12 * MINUTE + 31 * SECOND, {
    source: 'ec2',
    name: 'AuthorizeSecurityGroupIngress',
    who: TERRAFORM,
    agent: TERRAFORM_AGENT,
    ip: '35.171.24.9',
    request: { groupId: 'sg-0b7d3e6f2a1c49e85', ipPermissions: { items: [{ ipProtocol: 'tcp', fromPort: 5432, toPort: 5432, ipRanges: { items: [{ cidrIp: '10.20.4.0/24', description: 'analytics subnet' }] } }] } },
    response: { requestId: uuidOf('sg-response'), _return: true, securityGroupRuleSet: { items: [{ groupId: 'sg-0b7d3e6f2a1c49e85', securityGroupRuleId: 'sgr-0f4a2b6c8d1e3a5b7', isEgress: false, ipProtocol: 'tcp', fromPort: 5432, toPort: 5432, cidrIpv4: '10.20.4.0/24' }] } },
    readOnly: false,
  });
  // Every checkout-api deploy starts with GitHub Actions uploading the new code.
  each(from + 30 * SECOND, to + 30 * SECOND, CHECKOUT_DEPLOYS_FROM, DEPLOY_EVERY, (d, k) => {
    const sha = hexOf(`checkout|${k}`, 40);
    at(d - 30 * SECOND, {
      source: 'lambda',
      name: 'UpdateFunctionCode20150331v2',
      who: GITHUB_ACTIONS,
      agent: ACTIONS_AGENT,
      ip: '4.227.165.91',
      request: { functionName: 'checkout-api', s3Bucket: 'acme-lambda-artifacts', s3Key: `checkout-api/${sha}.zip`, publish: false, dryRun: false },
      response: {
        functionName: 'checkout-api',
        functionArn: fnArn('checkout-api'),
        runtime: 'nodejs20.x',
        handler: 'index.handler',
        codeSize: 1_843_211 + (mod(k, 7) * 913),
        codeSha256: Buffer.from(hexOf(`checkout|${k}|code`, 64), 'hex').toString('base64'),
        version: '$LATEST',
        lastUpdateStatus: 'InProgress',
        revisionId: uuidOf(`checkout|${k}|revision`),
      },
      readOnly: false,
    });
  });
  // …and every orders-api deploy with a new task definition revision.
  each(from + 20 * SECOND, to + 20 * SECOND, ECS_DEPLOYS_FROM, DEPLOY_EVERY, (d, k) => {
    at(d - 20 * SECOND, {
      source: 'ecs',
      name: 'UpdateService',
      who: GITHUB_ACTIONS,
      agent: ACTIONS_AGENT.replace('api/lambda', 'api/ecs'),
      ip: '4.227.165.91',
      request: { cluster: 'prod', service: 'orders-api', taskDefinition: `orders-api:${150 + k}`, forceNewDeployment: false },
      response: { service: { serviceName: 'orders-api', serviceArn: ECS_SERVICE_ARN, clusterArn: arn('ecs', 'us-east-1', 'cluster/prod'), taskDefinition: arn('ecs', 'us-east-1', `task-definition/orders-api:${150 + k}`), desiredCount: 2, launchType: 'FARGATE' } },
      readOnly: false,
    });
  });
  // A config or infrastructure change every 15 minutes.
  each(from, to, START_MIN + 40 * SECOND, 15 * MINUTE, (t, k) => {
    const n = mod(k, 3);
    if (n === 0) {
      at(t, {
        source: 'ssm',
        name: 'PutParameter',
        who: ALICE,
        agent: CLI,
        ip: '203.0.113.24',
        request: { name: '/storefront/prod/feature-flags', type: 'String', overwrite: true, value: 'HIDDEN_DUE_TO_SECURITY_REASONS' },
        response: { version: 40 + mod(k, 50), tier: 'Standard' },
        readOnly: false,
      });
    } else if (n === 1) {
      at(t, {
        source: 'lambda',
        name: 'UpdateFunctionConfiguration20150331v2',
        who: TERRAFORM,
        agent: TERRAFORM_AGENT,
        ip: '35.171.24.9',
        request: { functionName: 'image-resize', memorySize: 1024, timeout: 30, environment: { variables: { THUMBNAIL_SIZES: '160,480,1024' } } },
        response: { functionName: 'image-resize', functionArn: fnArn('image-resize'), runtime: 'python3.12', memorySize: 1024, timeout: 30, lastUpdateStatus: 'InProgress' },
        readOnly: false,
      });
    } else {
      const id = `i-0${hexOf(`runner|${k}`, 16)}`;
      at(t, {
        source: 'ec2',
        name: 'RunInstances',
        who: TERRAFORM,
        agent: TERRAFORM_AGENT,
        ip: '35.171.24.9',
        request: {
          instancesSet: { items: [{ imageId: 'ami-0c02fb55956c7d316', minCount: 1, maxCount: 1 }] },
          instanceType: 't3.medium',
          subnetId: 'subnet-0a7c3e9f1b5d24680',
          tagSpecificationSet: { items: [{ resourceType: 'instance', tags: [{ key: 'Name', value: `ci-runner-${mod(k, 100)}` }, { key: 'team', value: 'platform' }] }] },
        },
        response: { instancesSet: { items: [{ instanceId: id, instanceType: 't3.medium', currentState: { code: 0, name: 'pending' } }] }, ownerId: PROD },
        readOnly: false,
      });
    }
  });
  // Read-only calls (Opsvorn's own among them) and AWS services' calls are logged but are not changes.
  each(from, to, 13 * SECOND, MINUTE, (t, k) => {
    const n = mod(k, 3);
    const opsvorn = roleSession('OpsvornIntegration', opsvornSession);
    if (n === 0) at(t, { source: 'ec2', name: 'DescribeInstances', who: opsvorn, agent: 'opsvorn', ip: '198.51.100.7', request: { maxResults: 1000 }, response: null, readOnly: true });
    else if (n === 1) at(t, { source: 'monitoring', name: 'GetMetricData', who: opsvorn, agent: 'opsvorn', ip: '198.51.100.7', request: { startTime: iso(t - 5 * MINUTE), endTime: iso(t - MINUTE) }, response: null, readOnly: true });
    else at(t, { source: 'kms', name: 'Decrypt', who: LAMBDA_SERVICE, agent: 'lambda.amazonaws.com', ip: 'lambda.amazonaws.com', request: { encryptionAlgorithm: 'SYMMETRIC_DEFAULT' }, response: null, readOnly: true });
  });
  return out.sort((a, b) => a.t - b.t);
}

function trailRecord(c: TrailCall): Json {
  const seed = `trail|${c.name}|${c.t}`;
  return {
    eventVersion: '1.09',
    userIdentity: c.who,
    eventTime: isoSeconds(c.t),
    eventSource: `${c.source}.amazonaws.com`,
    eventName: c.name,
    awsRegion: 'us-east-1',
    sourceIPAddress: c.ip,
    userAgent: c.agent,
    requestParameters: c.request,
    responseElements: c.response ?? null,
    requestID: uuidOf(`${seed}|request`),
    eventID: uuidOf(`${seed}|event`),
    readOnly: c.readOnly,
    eventType: 'AwsApiCall',
    managementEvent: true,
    recipientAccountId: PROD,
    eventCategory: 'Management',
  };
}

/** The trail delivers to CloudWatch Logs about a minute after each call. */
const trailEvents = (from: number, to: number): LogEvent[] =>
  trailCalls(from - TRAIL_LAG, to - TRAIL_LAG).map((c) => ({ group: TRAIL_GROUP, stream: TRAIL_STREAM, t: c.t + TRAIL_LAG, message: JSON.stringify(trailRecord(c)) }));

const logEvents = (from: number, to: number): LogEvent[] => [...lambdaEvents(from, to), ...ecsEvents(from, to), ...flowEvents(from, to), ...trailEvents(from, to)];

// ------------------------------------------------------------------ EventBridge

const DETECTOR = hexOf('guardduty|detector', 32);
const BASTION = INSTANCES.find((i) => i.name === 'bastion')!;

function finding(t: number, k: number, type: string, severity: number, title: string, description: string, remote: { ip: string; port: number; org: string; country: string }): Json {
  const id = hexOf(`finding|${type}`, 32);
  return {
    schemaVersion: '2.0',
    accountId: PROD,
    region: 'us-east-1',
    partition: 'aws',
    id,
    arn: `arn:aws:guardduty:us-east-1:${PROD}:detector/${DETECTOR}/finding/${id}`,
    type,
    resource: {
      resourceType: 'Instance',
      instanceDetails: { instanceId: BASTION.id, instanceType: BASTION.type, availabilityZone: BASTION.az, imageId: 'ami-0c02fb55956c7d316', tags: [{ key: 'Name', value: BASTION.name }, { key: 'team', value: BASTION.team }] },
    },
    service: {
      serviceName: 'guardduty',
      detectorId: DETECTOR,
      action: {
        actionType: 'NETWORK_CONNECTION',
        networkConnectionAction: {
          connectionDirection: 'INBOUND',
          protocol: 'TCP',
          blocked: false,
          localPortDetails: { port: remote.port, portName: remote.port === 22 ? 'SSH' : 'Unknown' },
          remoteIpDetails: { ipAddressV4: remote.ip, organization: { asnOrg: remote.org }, country: { countryName: remote.country } },
        },
      },
      archived: false,
      count: 3 + mod(k, 40) * 7,
      eventFirstSeen: isoSeconds(t - 6 * HOUR),
      eventLastSeen: isoSeconds(t - 2 * MINUTE),
    },
    severity,
    createdAt: iso(t - 6 * HOUR),
    updatedAt: iso(t),
    title,
    description,
  };
}

/** EventBridge events of [from, to): ECS deployments, AWS Health and GuardDuty. */
function busEvents(from: number, to: number): Json[] {
  const out: Json[] = [];
  const at = (t: number, source: string, detailType: string, detail: Json, resources: string[] = []) => {
    if (t >= from && t < to) out.push({ version: '0', id: uuidOf(`bus|${detailType}|${t}`), 'detail-type': detailType, source, account: PROD, time: isoSeconds(t), region: 'us-east-1', resources, detail });
  };
  const notified = START_MIN - 50 * MINUTE;
  const window = Math.floor((START + 3 * DAY) / DAY) * DAY + 3 * HOUR;
  at(
    notified,
    'aws.health',
    'AWS Health Event',
    {
      eventArn: `arn:aws:health:us-east-1::event/RDS/AWS_RDS_MAINTENANCE_SCHEDULED/AWS_RDS_MAINTENANCE_SCHEDULED_${digitsOf('health', 13)}`,
      service: 'RDS',
      eventTypeCode: 'AWS_RDS_MAINTENANCE_SCHEDULED',
      eventTypeCategory: 'scheduledChange',
      eventScopeCode: 'ACCOUNT_SPECIFIC',
      communicationId: hexOf('health|communication', 64),
      startTime: new Date(window).toUTCString(),
      endTime: new Date(window + 2 * HOUR).toUTCString(),
      lastUpdatedTime: new Date(notified).toUTCString(),
      statusCode: 'upcoming',
      eventRegion: 'us-east-1',
      eventDescription: [
        {
          language: 'en_US',
          latestDescription: `Maintenance is scheduled for the Amazon RDS DB instance orders-db in the window starting ${new Date(window).toUTCString()}. The database engine will be upgraded from PostgreSQL 15.5 to 15.7, with up to 10 minutes of downtime. To apply the update at a time of your choosing before then, use the Amazon RDS console.`,
        },
      ],
      affectedEntities: [{ entityValue: 'orders-db' }],
    },
    ['orders-db'],
  );
  each(from, to, START_MIN - 21 * MINUTE, HOUR, (t, k) =>
    at(
      t,
      'aws.guardduty',
      'GuardDuty Finding',
      finding(t, k, 'Recon:EC2/PortProbeUnprotectedPort', 5, `Unprotected port on EC2 instance ${BASTION.id} is being probed.`, `EC2 instance ${BASTION.id} has an unprotected port which is being probed by a known malicious host.`, {
        ip: '45.155.205.233',
        port: 3389,
        org: 'Chang Way Technologies Co. Limited',
        country: 'Russia',
      }),
    ),
  );
  each(from, to, START_MIN + 25 * MINUTE, HOUR, (t, k) =>
    at(
      t,
      'aws.guardduty',
      'GuardDuty Finding',
      finding(t, k, 'UnauthorizedAccess:EC2/SSHBruteForce', 8, `185.220.101.47 is performing SSH brute force attacks against ${BASTION.id}.`, `185.220.101.47 is performing SSH brute force attacks against ${BASTION.id}. Brute force attacks are used to gain unauthorized access to your instance by guessing the SSH password.`, {
        ip: '185.220.101.47',
        port: 22,
        org: 'Zwiebelfreunde e.V.',
        country: 'Germany',
      }),
    ),
  );
  each(from - 4 * MINUTE, to, ECS_DEPLOYS_FROM, DEPLOY_EVERY, (d, k) => {
    const deploymentId = `ecs-svc/${digitsOf(`ecs-deploy|${k}`, 19)}`;
    const state = (t: number, eventName: string, reason: string) => at(t, 'aws.ecs', 'ECS Deployment State Change', { eventType: 'INFO', eventName, deploymentId, updatedAt: iso(t), reason }, [ECS_SERVICE_ARN]);
    state(d, 'SERVICE_DEPLOYMENT_IN_PROGRESS', `ECS deployment ${deploymentId} in progress.`);
    state(d + 4 * MINUTE, 'SERVICE_DEPLOYMENT_COMPLETED', `ECS deployment ${deploymentId} completed.`);
  });
  return out.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
}

// ------------------------------------------------------------------ the CloudWatch alarm

const SUBSCRIPTION_ARN = `${TOPIC}:${uuidOf('subscription')}`;
const pad2 = (n: number) => String(n).padStart(2, '0');

/** The SNS notification of the 5XX alarm changing state (the Message is CloudWatch's alarm JSON). */
function alarmNotification(state: 'ALARM' | 'OK', t: number): SnsMessage {
  const m = minuteOf(t) - MINUTE;
  const d = new Date(m);
  const when = `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${pad2(d.getUTCFullYear() % 100)} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:00`;
  const firing = state === 'ALARM';
  const reason = `Threshold Crossed: 1 out of the last 1 datapoints [${alb5xx(m).toFixed(1)} (${when})] was ${firing ? '' : 'not '}greater than the threshold (${ALARM_THRESHOLD.toFixed(1)}) (minimum 1 datapoint for ${firing ? 'OK -> ALARM' : 'ALARM -> OK'} transition).`;
  const message = {
    AlarmName: ALARM,
    AlarmDescription: '5XX responses from the storefront targets. Runbook: https://wiki.acme.com/runbooks/storefront-5xx',
    AWSAccountId: PROD,
    AlarmConfigurationUpdatedTimestamp: iso(minuteOf(START - 41 * DAY)).replace('Z', '+0000'),
    NewStateValue: state,
    NewStateReason: reason,
    StateChangeTime: iso(t).replace('Z', '+0000'),
    Region: 'US East (N. Virginia)',
    AlarmArn: `arn:aws:cloudwatch:us-east-1:${PROD}:alarm:${ALARM}`,
    OldStateValue: firing ? 'OK' : 'ALARM',
    OKActions: [TOPIC],
    AlarmActions: [TOPIC],
    InsufficientDataActions: [],
    Trigger: {
      MetricName: 'HTTPCode_Target_5XX_Count',
      Namespace: 'AWS/ApplicationELB',
      StatisticType: 'Statistic',
      Statistic: 'SUM',
      Unit: null,
      Dimensions: [{ value: LB, name: 'LoadBalancer' }],
      Period: 60,
      EvaluationPeriods: 1,
      DatapointsToAlarm: 1,
      ComparisonOperator: 'GreaterThanThreshold',
      Threshold: ALARM_THRESHOLD,
      TreatMissingData: 'missing',
      EvaluateLowSampleCountPercentile: '',
    },
  };
  return {
    Type: 'Notification',
    MessageId: randomUUID(),
    TopicArn: TOPIC,
    Subject: `${state}: "${ALARM}" in US East (N. Virginia)`,
    Message: JSON.stringify(message),
    Timestamp: iso(t),
    UnsubscribeURL: `https://sns.us-east-1.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=${SUBSCRIPTION_ARN}`,
  };
}

// ------------------------------------------------------------------ Firehose and EventBridge deliveries

/** CloudWatch units as the OpenTelemetry metric stream writes them (UCUM). */
const UCUM: Record<string, string> = { Percent: '%', Bytes: 'By', Count: '{Count}', 'Count/Second': '{Count}/s', Seconds: 's', Milliseconds: 'ms', 'Bytes/Second': 'By/s', None: '1' };

function varint(n: number): Buffer {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}

/** A minute of a region's metrics as an OpenTelemetry 1.0 metric stream record: a length-delimited ExportMetricsServiceRequest of summaries. */
function otelRecord(region: string, m: number, defs: MetricDef[]): Buffer | null {
  const metrics: Buffer[] = [];
  for (const d of defs) {
    const s = d.at(m);
    if (!s) continue;
    const point = pb.msg(
      1,
      otlp.attrs(7, { Namespace: d.namespace, MetricName: d.metricName, Dimensions: d.dimensions }),
      pb.fixed64(2, nanos(m)),
      pb.fixed64(3, nanos(m + MINUTE)),
      pb.fixed64(4, Math.round(s.count)),
      pb.double(5, s.sum),
      pb.msg(6, pb.double(1, 0), pb.double(2, s.min)),
      pb.msg(6, pb.double(1, 1), pb.double(2, s.max)),
      ...(s.p99 === undefined ? [] : [pb.msg(6, pb.double(1, 0.99), pb.double(2, s.p99))]),
    );
    metrics.push(pb.msg(2, pb.string(1, `amazonaws.com/${d.namespace}/${d.metricName}`), pb.string(3, UCUM[d.unit] ?? '1'), pb.msg(11, point)));
  }
  if (!metrics.length) return null;
  const request = pb.msg(
    1,
    otlp.resource({ 'cloud.provider': 'aws', 'cloud.account.id': PROD, 'cloud.region': region, 'aws.exporter.arn': `arn:aws:cloudwatch:${region}:${PROD}:metric-stream/opsvorn-metrics` }),
    pb.msg(2, otlp.scope('aws.cloudwatch', '1.0.0'), ...metrics),
  );
  return cat(varint(request.length), request);
}

/** A minute of a region's metrics as a JSON metric stream record (newline-delimited). */
function jsonRecord(region: string, m: number, defs: MetricDef[]): Buffer | null {
  const lines: string[] = [];
  for (const d of defs) {
    const s = d.at(m);
    if (!s) continue;
    const value = { max: s.max, min: s.min, sum: s.sum, count: s.count, ...(s.p99 === undefined ? {} : { p99: s.p99 }) };
    lines.push(JSON.stringify({ metric_stream_name: 'opsvorn-metrics', account_id: PROD, region, namespace: d.namespace, metric_name: d.metricName, dimensions: d.dimensions, timestamp: m, value, unit: d.unit }));
  }
  return lines.length ? Buffer.from(`${lines.join('\n')}\n`) : null;
}

/** CloudWatch Logs subscription payloads (gzip), one per log stream and up to 400 events. */
function logRecords(list: LogEvent[]): Buffer[] {
  const byStream = new Map<string, LogEvent[]>();
  for (const e of list) {
    const key = `${e.group}\n${e.stream}`;
    let events = byStream.get(key);
    if (!events) byStream.set(key, (events = []));
    events.push(e);
  }
  const out: Buffer[] = [];
  for (const events of byStream.values()) {
    events.sort((a, b) => a.t - b.t);
    for (let i = 0; i < events.length; i += 400) {
      const batch = events.slice(i, i + 400);
      const payload = {
        messageType: 'DATA_MESSAGE',
        owner: PROD,
        logGroup: batch[0].group,
        logStream: batch[0].stream,
        subscriptionFilters: ['opsvorn-logs'],
        logEvents: batch.map((e) => ({ id: digitsOf(`${e.group}|${e.stream}|${e.t}|${e.message}`, 56), timestamp: e.t, message: e.message })),
      };
      out.push(gzipSync(JSON.stringify(payload)));
    }
  }
  return out;
}

/** The message CloudWatch Logs sends when a subscription filter is created. */
const controlRecord = () =>
  gzipSync(
    JSON.stringify({
      messageType: 'CONTROL_MESSAGE',
      owner: 'CloudwatchLogs',
      logGroup: '',
      logStream: '',
      subscriptionFilters: [],
      logEvents: [{ id: '', timestamp: Date.now(), message: 'CWL CONTROL MESSAGE: Checking health of destination Firehose.' }],
    }),
  );

let ingestToken = '';

/** Delivers records like a Firehose HTTP endpoint destination (gzip, the access key header, common attributes). */
async function firehose(stream: string, region: string, type: 'metrics' | 'cloudwatch_logs', records: Buffer[]): Promise<void> {
  for (let i = 0; i < records.length; i += 100) {
    const requestId = randomUUID();
    const body = gzipSync(JSON.stringify({ requestId, timestamp: Date.now(), records: records.slice(i, i + 100).map((r) => ({ data: r.toString('base64') })) }));
    const res = await app.inject({
      method: 'POST',
      url: '/aws/firehose',
      payload: body,
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'user-agent': 'Amazon Kinesis Data Firehose Agent/1.0',
        'x-amz-firehose-protocol-version': '1.0',
        'x-amz-firehose-request-id': requestId,
        'x-amz-firehose-source-arn': `arn:aws:firehose:${region}:${PROD}:deliverystream/${stream}`,
        'x-amz-firehose-access-key': ingestToken,
        'x-amz-firehose-common-attributes': JSON.stringify({ commonAttributes: { opsvorn_type: type } }),
      },
    });
    if (res.statusCode !== 200) throw new Error(`Firehose delivery to ${stream} (${region}) -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  }
}

const OTEL_DEFS = METRICS.filter((d) => d.via === 'otel');
const JSON_DEFS = METRICS.filter((d) => d.via === 'json');

/** Streams the metrics of the minutes starting in [from, to); returns the records sent. */
async function deliverMetrics(from: number, to: number): Promise<number> {
  const otel: Buffer[] = [];
  const json: Buffer[] = [];
  for (let m = from; m < to; m += MINUTE) {
    const a = otelRecord('us-east-1', m, OTEL_DEFS);
    if (a) otel.push(a);
    const b = jsonRecord('eu-west-1', m, JSON_DEFS);
    if (b) json.push(b);
  }
  await firehose('opsvorn-metrics', 'us-east-1', 'metrics', otel);
  await firehose('opsvorn-metrics', 'eu-west-1', 'metrics', json);
  return otel.length + json.length;
}

/** Forwards the log events written in [from, to); returns the events sent. */
async function deliverLogs(from: number, to: number, extra: Buffer[] = []): Promise<number> {
  const list = logEvents(from, to);
  await firehose('opsvorn-logs', 'us-east-1', 'cloudwatch_logs', [...extra, ...logRecords(list)]);
  return list.length;
}

/** Sends the EventBridge events of [from, to) one by one, like an API destination; returns the events sent. */
async function deliverEvents(from: number, to: number): Promise<number> {
  const list = busEvents(from, to);
  for (const e of list) {
    const res = await app.inject({ method: 'POST', url: '/aws/events', payload: e, headers: { 'x-opsvorn-key': ingestToken, 'user-agent': 'Amazon/EventBridge/ApiDestinations' } });
    if (res.statusCode !== 202) throw new Error(`EventBridge delivery (${e['detail-type']}) -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  }
  return list.length;
}

// ------------------------------------------------------------------ SNS

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const CERT_URL = `https://sns.us-east-1.amazonaws.com/SimpleNotificationService-${hexOf('sns-cert', 32)}.pem`;
const CERT = selfSignedCertificate(privateKey, publicKey, new Date(START - DAY), new Date(START + 30 * DAY));
/** The Storefront service's CloudWatch integration URL path. */
let hookPath = '';

/** Posts a signed SNS message like an HTTPS subscription does. */
async function postSns(m: SnsMessage): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: hookPath,
    payload: JSON.stringify(signSnsMessage(m, privateKey, CERT_URL, '1')),
    headers: {
      'content-type': 'text/plain; charset=UTF-8',
      'user-agent': 'Amazon Simple Notification Service Agent',
      'x-amz-sns-message-type': m.Type,
      'x-amz-sns-message-id': m.MessageId,
      'x-amz-sns-topic-arn': m.TopicArn,
      ...(m.Type === 'Notification' ? { 'x-amz-sns-subscription-arn': SUBSCRIPTION_ARN } : {}),
    },
  });
  if (res.statusCode >= 300) throw new Error(`SNS ${m.Type} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
}

/** Opsvorn fetches the signing certificate and confirms the subscription; this answers for SNS. */
function answerSns(): void {
  setSnsFetcher(async (url, purpose) => {
    if (purpose === 'confirm') {
      return {
        status: 200,
        body: `<ConfirmSubscriptionResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/"><ConfirmSubscriptionResult><SubscriptionArn>${SUBSCRIPTION_ARN}</SubscriptionArn></ConfirmSubscriptionResult><ResponseMetadata><RequestId>${randomUUID()}</RequestId></ResponseMetadata></ConfirmSubscriptionResponse>`,
      };
    }
    return url === CERT_URL ? { status: 200, body: CERT } : { status: 404, body: '<Error><Code>NoSuchKey</Code></Error>' };
  });
}

function subscriptionConfirmation(): SnsMessage {
  const token = hexOf('sns|subscription-token', 256);
  return {
    Type: 'SubscriptionConfirmation',
    MessageId: randomUUID(),
    Token: token,
    TopicArn: TOPIC,
    Message: `You have chosen to subscribe to the topic ${TOPIC}.\nTo confirm the subscription, visit the SubscribeURL included in this message.`,
    SubscribeURL: `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${TOPIC}&Token=${token}`,
    Timestamp: iso(Date.now()),
  };
}

let alarmState: 'OK' | 'ALARM' = 'OK';

/** Publishes the alarm's state changes. */
async function alarmTick(now: number): Promise<void> {
  const state = alarmFiring(now) ? 'ALARM' : 'OK';
  if (state === alarmState) return;
  await postSns(alarmNotification(state, now));
  alarmState = state;
}

// ------------------------------------------------------------------ Opsvorn

/** A third account whose role trusts any external ID, for trying the setup wizard (one instance). */
export const STAGING = '222233334444';
const STAGING_INSTANCE: FakeInstance = {
  id: 'i-0b5f3c1a7e9d24680',
  type: 't3.small',
  az: 'us-east-1a',
  state: 'running',
  tags: { Name: 'staging-web-1', service: 'storefront', team: 'web', env: 'staging' },
  architecture: 'x86_64',
  privateIp: '10.40.1.10',
  launchTime: iso(minuteOf(START - 3 * DAY)),
  imageId: 'ami-0c02fb55956c7d316',
};

export const fake = fakeAws({
  account: OPSVORN_ACCOUNT,
  keys: { [POLLER_KEY]: POLLER_SECRET },
  users: { [POLLER_KEY]: 'opsvorn-poller' },
  roles: {
    // The production role's external ID is set once the account exists (Opsvorn derives it from the account's id).
    [ROLE(PROD)]: { externalId: 'not-yet-known' },
    [ROLE(SANDBOX)]: { externalId: SANDBOX_EXTERNAL_ID },
    [ROLE(STAGING)]: {},
  },
  accounts: {
    [PROD]: fakeRegions(),
    [STAGING]: { 'us-east-1': { instances: [STAGING_INSTANCE], metrics: [{ namespace: 'AWS/EC2', metricName: 'CPUUtilization', dimensions: { InstanceId: STAGING_INSTANCE.id } }] } },
  },
});

interface PollResponse {
  result: { ok: boolean; message: string; records: number };
}

const accountConfig = (account: string) => ({
  regions: REGIONS,
  polling: true,
  pollMetrics: true,
  collectResources: true,
  namespaces: [...AWS_DEFAULT_POLL_NAMESPACES, 'AWS/ECS', 'AWS/ElastiCache', 'AWS/NATGateway', 'AWS/SNS'],
  periodSeconds: 60,
  roleArn: ROLE(account),
  endpointUrl,
});

/** Where the deliveries stand: everything before these has been sent. */
let metricsUntil = 0;
let logsUntil = 0;
let eventsUntil = 0;

async function seed(options: AwsStoryOptions): Promise<{ accountId: string; seeded: AwsStorySeeded }> {
  ingestToken = options.ingestToken ?? (await api<{ token: string }>('POST', '/ingest-keys', { name: 'AWS Firehose' })).token;

  const keys = options.accountKeys ? { secrets: { accessKeyId: POLLER_KEY, secretAccessKey: POLLER_SECRET } } : {};
  const prod = await api<{ id: string }>('POST', '/cloud/accounts', { provider: 'aws', name: 'Acme production', tags: { env: 'production' }, config: accountConfig(PROD), ...keys });
  const sandbox = options.sandbox
    ? await api<{ id: string }>('POST', '/cloud/accounts', { provider: 'aws', name: 'Acme sandbox', tags: { env: 'sandbox' }, config: accountConfig(SANDBOX), ...keys })
    : null;
  // The trust policy of the production role names the external ID Opsvorn shows for the account.
  fake.roles.set(ROLE(PROD), { externalId: awsExternalId(ctx, prod.id, {}) });
  opsvornSession = `opsvorn-${prod.id.slice(0, 8)}`;
  // Poll-only namespaces start an hour back, like an account connected an hour ago.
  await setSetting(ctx.db, pollSettingKey(prod.id), { watermarks: Object.fromEntries(REGIONS.map((r) => [r, HISTORY_FROM])), summary: null });
  // The metric streams have been running: the first poll skips their namespaces.
  const state = awsState(ctx);
  for (const d of METRICS) if (d.via !== 'poll') state.noteStream(PROD, d.region, d.namespace);

  // The 5XX alarm notifies an SNS topic with an HTTPS subscription to the Storefront service.
  const serviceId = options.serviceId ?? String((await api<{ id: string | number }>('POST', '/services', { name: 'Storefront' })).id);
  const key = await api<{ url: string }>('POST', `/services/${serviceId}/integration-keys`, { name: 'AWS alarms (opsvorn-alarms topic)', type: 'cloudwatch' });
  hookPath = new URL(key.url).pathname;
  answerSns();
  await postSns(subscriptionConfirmation());

  // Polling first loads the resource tags the streamed metrics and logs are tagged with.
  const polled = await api<PollResponse>('POST', `/cloud/accounts/${prod.id}/poll`);
  if (!polled.result.ok) throw new Error(`the first poll of "Acme production" failed: ${polled.result.message}`);
  const failed = sandbox ? await api<PollResponse>('POST', `/cloud/accounts/${sandbox.id}/poll`) : null;

  const now = Date.now();
  let records = 0;
  let logs = 0;
  metricsUntil = minuteOf(now - METRIC_LAG);
  for (let t = HISTORY_FROM; t < metricsUntil; t += 10 * MINUTE) records += await deliverMetrics(t, Math.min(t + 10 * MINUTE, metricsUntil));
  logsUntil = now - LOG_LAG;
  for (let t = HISTORY_FROM; t < logsUntil; t += 10 * MINUTE) logs += await deliverLogs(t, Math.min(t + 10 * MINUTE, logsUntil), t === HISTORY_FROM ? [controlRecord()] : []);
  eventsUntil = now;
  const sent = await deliverEvents(HISTORY_FROM, eventsUntil);
  return { accountId: prod.id, seeded: { records, logs, events: sent, sandbox: failed?.result.message ?? '' } };
}

// ------------------------------------------------------------------ the live loop

let stopping = false;
let liveTimer: NodeJS.Timeout | null = null;
let liveRun: Promise<void> = Promise.resolve();
let liveFailures = 0;
let logFailure = (message: string): void => console.error(message);

async function liveTick(): Promise<void> {
  if (stopping) return;
  const now = Date.now();
  try {
    // After a stall (a sleeping laptop), skip ahead rather than replaying hours.
    const metricsTo = minuteOf(now - METRIC_LAG);
    metricsUntil = Math.max(metricsUntil, metricsTo - 2 * HOUR);
    if (metricsTo > metricsUntil) {
      await deliverMetrics(metricsUntil, metricsTo);
      metricsUntil = metricsTo;
    }
    const logsTo = now - LOG_LAG;
    logsUntil = Math.max(logsUntil, logsTo - 30 * MINUTE);
    if (logsTo > logsUntil) {
      await deliverLogs(logsUntil, logsTo);
      logsUntil = logsTo;
    }
    eventsUntil = Math.max(eventsUntil, now - 30 * MINUTE);
    await deliverEvents(eventsUntil, now);
    eventsUntil = now;
    await alarmTick(now);
    // The fake records every call it answers; nothing reads them here.
    fake.calls.length = 0;
    liveFailures = 0;
  } catch (err) {
    if (liveFailures++ % 20 === 0) logFailure(`  Live AWS data failed: ${errorMessage(err)}`);
  }
}

function startLive(): void {
  if (stopping || liveTimer) return;
  liveRun = liveTick();
  liveTimer = setInterval(() => {
    liveRun = liveRun.then(liveTick);
  }, LIVE_MS);
}

async function stopLive(): Promise<void> {
  stopping = true;
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = null;
  await liveRun.catch(() => undefined);
  setSnsFetcher(null);
}

/**
 * Connects the AWS accounts to a running Opsvorn and delivers an hour of history. One story per
 * process: the simulation's clock, the fake AWS and the SNS answerer are module state.
 */
export async function seedAwsStory(target: AwsStoryTarget, options: AwsStoryOptions): Promise<AwsStory> {
  ({ app, ctx, api } = target);
  endpointUrl = options.endpointUrl;
  if (options.log) logFailure = options.log;
  try {
    const { accountId, seeded } = await seed(options);
    return { accountId, seeded, start: startLive, stop: stopLive };
  } catch (err) {
    setSnsFetcher(null);
    throw err;
  }
}
