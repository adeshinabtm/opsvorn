// Amazon Data Firehose HTTP endpoint (POST /aws/firehose): the delivery contract, CloudWatch metric
// streams (JSON and OpenTelemetry 1.0), CloudWatch Logs subscriptions (Lambda, flow logs,
// CloudTrail), text records and common attributes.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AWS_LAMBDA_ENHANCED as M } from '../src/shared/aws';
import { awsState } from '../src/telemetry/aws/state';
import { type ChangeEventInput, setChangeEventSink } from '../src/telemetry/intake/changes';
import { bootIntake, cat, type Harness, nanos, otlp, pb } from './intake-helpers';
import { stores } from './intake-stores';

const metricSink = vi.hoisted(() => ({ samples: [] as Array<Record<string, any>>, fail: false }));

vi.mock('../src/telemetry/metrics/store', async (orig) => ({
  ...(await orig<object>()),
  ingestMetrics: async (_ctx: unknown, samples: Array<Record<string, any>>) => {
    if (metricSink.fail) throw new Error('metrics store unavailable (test)');
    metricSink.samples.push(...samples);
    return { accepted: samples.length, rejected: 0 };
  },
}));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));

const ACCOUNT = '111122223333';
const STREAM_ARN = `arn:aws:firehose:us-east-1:${ACCOUNT}:deliverystream/opsvorn-telemetry`;
const ENV_KEYS = ['OPSVORN_INTAKE_MAX_BODY_MB', 'OPSVORN_AWS_FIREHOSE_MAX_BODY_MB'] as const;

let h: Harness;
const changes: ChangeEventInput[] = [];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  // A small generic intake limit shows that the Firehose endpoint has its own (2 MB here).
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.OPSVORN_INTAKE_MAX_BODY_MB = '1';
  process.env.OPSVORN_AWS_FIREHOSE_MAX_BODY_MB = '2';
  h = await bootIntake();
  setChangeEventSink(async (_ctx, events) => {
    changes.push(...events);
  });
});

afterAll(async () => {
  setChangeEventSink(null);
  await h?.close();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

beforeEach(() => {
  stores.reset();
  metricSink.samples.length = 0;
  metricSink.fail = false;
  changes.length = 0;
});

let seq = 0;

interface DeliveryOptions {
  requestId?: string;
  /** Common attributes of the delivery stream. */
  attributes?: Record<string, string>;
  sourceArn?: string;
  key?: string | null;
  gzip?: boolean;
}

function deliver(records: Array<Buffer | string>, opts: DeliveryOptions = {}) {
  const requestId = opts.requestId ?? `req-${++seq}`;
  const body = JSON.stringify({ requestId, timestamp: Date.now(), records: records.map((r) => ({ data: Buffer.from(r).toString('base64') })) });
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-amz-firehose-protocol-version': '1.0',
    'x-amz-firehose-request-id': requestId,
    'x-amz-firehose-source-arn': opts.sourceArn ?? STREAM_ARN,
  };
  if (opts.key !== null) headers['x-amz-firehose-access-key'] = opts.key ?? h.key;
  if (opts.attributes) headers['x-amz-firehose-common-attributes'] = JSON.stringify({ commonAttributes: opts.attributes });
  let payload: Buffer | string = body;
  if (opts.gzip) {
    payload = gzipSync(body);
    headers['content-encoding'] = 'gzip';
  }
  return h.send('POST', '/aws/firehose', payload, { key: null, headers });
}

const sample = (name: string) => metricSink.samples.filter((s) => s.name === name);
const one = (name: string) => {
  const found = sample(name);
  expect(found, name).toHaveLength(1);
  return found[0]!;
};

/** A CloudWatch Logs subscription payload as Firehose receives it (gzip). */
function cwl(logGroup: string, logStream: string, events: Array<[number, string]>, messageType = 'DATA_MESSAGE'): Buffer {
  return gzipSync(
    JSON.stringify({
      messageType,
      owner: ACCOUNT,
      logGroup,
      logStream,
      subscriptionFilters: ['opsvorn'],
      logEvents: events.map(([timestamp, message], i) => ({ id: `3${timestamp}${i}`, timestamp, message })),
    }),
  );
}

function varint(n: number): Buffer {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}

interface OtelPoint {
  namespace: string;
  metric: string;
  dimensions: Record<string, string>;
  unit: string;
  start: number;
  count: number;
  sum: number;
  min: number;
  max: number;
  quantiles?: Record<number, number>;
}

/** One OpenTelemetry 1.0.0 metric stream record: varint-length-delimited ExportMetricsServiceRequest. */
function otelRecord(points: OtelPoint[], region = 'us-east-1'): Buffer {
  const metrics = points.map((p) =>
    pb.msg(
      2,
      pb.string(1, `amazonaws.com/${p.namespace}/${p.metric}`),
      pb.string(3, p.unit),
      pb.msg(
        11,
        pb.msg(
          1,
          otlp.attrs(7, { Namespace: p.namespace, MetricName: p.metric, Dimensions: p.dimensions }),
          pb.fixed64(2, nanos(p.start)),
          pb.fixed64(3, nanos(p.start + 60_000)),
          pb.fixed64(4, p.count),
          pb.double(5, p.sum),
          pb.msg(6, pb.double(1, 0), pb.double(2, p.min)),
          pb.msg(6, pb.double(1, 1), pb.double(2, p.max)),
          ...Object.entries(p.quantiles ?? {}).map(([q, v]) => pb.msg(6, pb.double(1, Number(q)), pb.double(2, v))),
        ),
      ),
    ),
  );
  const request = pb.msg(
    1,
    otlp.resource({ 'cloud.provider': 'aws', 'cloud.account.id': ACCOUNT, 'cloud.region': region, 'aws.exporter.arn': `arn:aws:cloudwatch:${region}:${ACCOUNT}:metric-stream/opsvorn` }),
    pb.msg(2, otlp.scope('aws.cloudwatch', '1.0.0'), ...metrics),
  );
  return cat(varint(request.length), request);
}

const minute = () => Math.floor(Date.now() / 60_000) * 60_000 - 120_000;

describe('Firehose delivery contract', () => {
  it('acknowledges with the request id and accepts the key as X-Amz-Firehose-Access-Key', async () => {
    const res = await deliver(['hello from firehose'], { requestId: 'a1b2c3' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const body = res.json();
    expect(body).toEqual({ requestId: 'a1b2c3', timestamp: expect.any(Number) });
    expect(stores.logs).toHaveLength(1);
  });

  it('answers errors in the Firehose shape with the request id echoed', async () => {
    const missing = await deliver(['x'], { requestId: 'no-key', key: null });
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({ requestId: 'no-key', timestamp: expect.any(Number), errorMessage: expect.stringContaining('Missing API key') });

    const wrong = await deliver(['x'], { requestId: 'bad-key', key: 'vgi_not_a_real_key' });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().requestId).toBe('bad-key');

    const notJson = await h.send('POST', '/aws/firehose', 'records=1', { key: null, headers: { 'x-amz-firehose-access-key': h.key, 'x-amz-firehose-request-id': 'garbage', 'content-type': 'application/json' } });
    expect(notJson.statusCode).toBe(400);
    expect(notJson.json()).toMatchObject({ requestId: 'garbage', errorMessage: expect.stringContaining('Body is not JSON') });

    const noRecords = await h.send('POST', '/aws/firehose', { requestId: 'r' }, { key: null, headers: { 'x-amz-firehose-access-key': h.key } });
    expect(noRecords.statusCode).toBe(400);
    expect(noRecords.json().errorMessage).toContain('"records"');

    // A bearer token works too (a plain HTTP client instead of Firehose).
    const bearer = await h.send('POST', '/aws/firehose', { requestId: 'bearer', timestamp: Date.now(), records: [] });
    expect(bearer.statusCode).toBe(200);
  });

  it('skips undecodable records but acknowledges the delivery', async () => {
    const body = JSON.stringify({ requestId: 'mixed', timestamp: Date.now(), records: [{ data: '!!not base64!!' }, { nodata: true }, { data: Buffer.from('kept line').toString('base64') }, { data: Buffer.from([0x1f, 0x8b, 1, 2, 3]).toString('base64') }] });
    const res = await h.send('POST', '/aws/firehose', body, { key: null, headers: { 'x-amz-firehose-access-key': h.key, 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);
    expect(stores.logs.map((l) => l.message)).toEqual(['kept line']);
    const activity = await h.api('GET', '/aws/activity');
    expect(activity.firehose.lastError).toMatch(/record\(s\) skipped/);
  });

  it('accepts gzip request bodies and large batches up to OPSVORN_AWS_FIREHOSE_MAX_BODY_MB', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'x'.repeat(500)}`);
    const big = await deliver(lines, { requestId: 'big' });
    expect(big.statusCode).toBe(200);
    expect(big.json().requestId).toBe('big');
    expect(stores.logs).toHaveLength(2000);

    stores.reset();
    const zipped = await deliver(['compressed line'], { gzip: true });
    expect(zipped.statusCode).toBe(200);
    expect(stores.logs.map((l) => l.message)).toEqual(['compressed line']);

    const tooBig = await deliver(Array.from({ length: 3000 }, () => 'y'.repeat(700)), { requestId: 'too-big' });
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.json()).toEqual({ requestId: 'too-big', timestamp: expect.any(Number), errorMessage: expect.stringContaining('OPSVORN_AWS_FIREHOSE_MAX_BODY_MB') });
  });

  it('answers 503 when a store fails and stores each stage once across retries', async () => {
    const records = [
      JSON.stringify({ metric_stream_name: 'opsvorn', account_id: ACCOUNT, region: 'us-east-1', namespace: 'AWS/SQS', metric_name: 'NumberOfMessagesSent', dimensions: { QueueName: 'orders' }, timestamp: minute(), value: { max: 3, min: 1, sum: 10, count: 5 }, unit: 'Count' }),
      'a log line',
    ];
    stores.mode = 'throw';
    const first = await deliver(records, { requestId: 'retry-me' });
    expect(first.statusCode).toBe(503);
    expect(first.headers['retry-after']).toBe('30');
    expect(first.json()).toMatchObject({ requestId: 'retry-me', errorMessage: expect.stringContaining('temporarily unavailable') });
    expect(sample('aws.sqs.number_of_messages_sent')).toHaveLength(1);

    stores.mode = 'accept';
    const second = await deliver(records, { requestId: 'retry-me' });
    expect(second.statusCode).toBe(200);
    expect(sample('aws.sqs.number_of_messages_sent')).toHaveLength(1);
    expect(stores.logs).toHaveLength(1);

    const third = await deliver(records, { requestId: 'retry-me' });
    expect(third.statusCode).toBe(200);
    expect(stores.logs).toHaveLength(1);
    expect(stores.calls).toBe(2);

    metricSink.fail = true;
    const down = await deliver(records, { requestId: 'metrics-down' });
    expect(down.statusCode).toBe(503);
    expect(down.json().errorMessage).toContain('metrics');
    expect(stores.logs).toHaveLength(1);
  });

  it('applies the delivery stream ARN and common attributes', async () => {
    const res = await deliver(['{"message":"charged card","level":"warn","service":"ignored"}', 'plain ERROR text line'], {
      sourceArn: `arn:aws:firehose:eu-west-1:${ACCOUNT}:deliverystream/app-logs`,
      attributes: { opsvorn_service: 'checkout', opsvorn_env: 'prod', opsvorn_tags: 'team:payments,tier:1', 'cost-center': 'cc-42', opsvorn_source: 'nginx' },
    });
    expect(res.statusCode).toBe(200);
    expect(stores.logs).toHaveLength(2);
    const [json, text] = stores.logs;
    expect(json).toMatchObject({ message: 'charged card', status: 'warn', service: 'checkout', env: 'prod', source: 'nginx' });
    expect(json!.tags).toEqual({ team: 'payments', tier: '1', 'cost-center': 'cc-42', region: 'eu-west-1', aws_account: ACCOUNT });
    expect(text).toMatchObject({ message: 'plain ERROR text line', status: 'error', service: 'checkout' });
    expect((text!.attributes as any).aws.firehose.deliveryStream).toBe('app-logs');
  });

  it('rejects records that do not match a forced opsvorn_type', async () => {
    const res = await deliver(['just text', JSON.stringify({ metric_stream_name: 's', namespace: 'AWS/EC2', metric_name: 'CPUUtilization', timestamp: minute(), value: { sum: 1, count: 1, min: 1, max: 1 } })], {
      attributes: { opsvorn_type: 'metrics' },
    });
    expect(res.statusCode).toBe(200);
    expect(stores.logs).toHaveLength(0);
    expect(sample('aws.ec2.cpuutilization')).toHaveLength(1);
  });
});

describe('CloudWatch metric streams', () => {
  it('maps JSON records to a summary distribution plus percentile gauges', async () => {
    const ts = minute();
    const lines = [
      { metric_stream_name: 'opsvorn', account_id: ACCOUNT, region: 'us-east-1', namespace: 'AWS/Lambda', metric_name: 'Duration', dimensions: { FunctionName: 'checkout' }, timestamp: ts, value: { max: 812.3, min: 12.5, sum: 2401.7, count: 12, p99: 790.1, p50: 120.4 }, unit: 'Milliseconds' },
      { metric_stream_name: 'opsvorn', account_id: ACCOUNT, region: 'us-east-1', namespace: 'AWS/ApplicationELB', metric_name: 'HTTPCode_Target_5XX_Count', dimensions: { LoadBalancer: 'app/web/50dc6c495c0c9188' }, timestamp: ts, value: { max: 2, min: 0, sum: 3, count: 4 }, unit: 'Count' },
      { metric_stream_name: 'opsvorn', account_id: ACCOUNT, region: 'us-east-1', namespace: 'MyApp/Orders', metric_name: 'OrdersPlaced', dimensions: {}, timestamp: ts, value: { max: 5, min: 5, sum: 5, count: 1 }, unit: 'None' },
    ];
    // JSON records hold newline-delimited objects; one record carries two, the other one.
    const res = await deliver([`${JSON.stringify(lines[0])}\n${JSON.stringify(lines[1])}\n`, `${JSON.stringify(lines[2])}\n`]);
    expect(res.statusCode).toBe(200);

    const duration = one('aws.lambda.duration');
    expect(duration).toMatchObject({
      kind: 'distribution',
      timestamp: ts,
      unit: 'millisecond',
      summary: { count: 12, sum: 2401.7, min: 12.5, max: 812.3 },
      tags: { functionname: 'checkout', region: 'us-east-1', aws_account: ACCOUNT },
      host: null,
    });
    expect(duration.value).toBeCloseTo(2401.7 / 12);
    expect(one('aws.lambda.duration.p99')).toMatchObject({ kind: 'gauge', value: 790.1, unit: 'millisecond', tags: { functionname: 'checkout' } });
    expect(one('aws.lambda.duration.p50').value).toBe(120.4);
    expect(one('aws.applicationelb.httpcode_target_5xx')).toMatchObject({ unit: null, summary: { sum: 3, count: 4 }, tags: { loadbalancer: 'app/web/50dc6c495c0c9188' } });
    expect(one('myapp.orders.orders_placed').summary).toEqual({ count: 1, sum: 5, min: 5, max: 5 });

    const activity = await h.api('GET', '/aws/activity');
    const acct = activity.accounts.find((a: any) => a.awsAccountId === ACCOUNT);
    expect(acct.metrics.count).toBeGreaterThanOrEqual(3);
    expect(acct.namespaces).toEqual(expect.arrayContaining(['AWS/Lambda', 'AWS/ApplicationELB', 'MyApp/Orders']));
    expect(acct.regions).toContain('us-east-1');
  });

  it('decodes OpenTelemetry 1.0.0 records (several requests per record)', async () => {
    const ts = minute();
    const record = cat(
      otelRecord([
        { namespace: 'AWS/EC2', metric: 'CPUUtilization', dimensions: { InstanceId: 'i-0f1e2d3c4b5a69788' }, unit: 'Percent', start: ts, count: 5, sum: 212.5, min: 30, max: 55.5 },
        { namespace: 'AWS/Lambda', metric: 'Duration', dimensions: { FunctionName: 'search', Resource: 'search' }, unit: 'Milliseconds', start: ts, count: 3, sum: 300, min: 50, max: 200, quantiles: { 0.99: 199, 0.999: 199.9 } },
      ]),
      otelRecord([{ namespace: 'AWS/SQS', metric: 'ApproximateAgeOfOldestMessage', dimensions: { QueueName: 'emails' }, unit: 'Seconds', start: ts, count: 1, sum: 42, min: 42, max: 42 }], 'eu-west-1'),
    );
    const res = await deliver([record]);
    expect(res.statusCode).toBe(200);

    const cpu = one('aws.ec2.cpuutilization');
    expect(cpu).toMatchObject({ kind: 'distribution', timestamp: ts, unit: 'percent', host: 'i-0f1e2d3c4b5a69788', summary: { count: 5, sum: 212.5, min: 30, max: 55.5 } });
    expect(cpu.tags).toMatchObject({ instanceid: 'i-0f1e2d3c4b5a69788', region: 'us-east-1', aws_account: ACCOUNT });
    expect(one('aws.lambda.duration.p99').value).toBe(199);
    expect(one('aws.lambda.duration.p99.9').value).toBe(199.9);
    expect(one('aws.sqs.approximate_age_of_oldest_message')).toMatchObject({ unit: 'second', tags: { queuename: 'emails', region: 'eu-west-1' } });

    // EC2 datapoints register the instance as a host.
    const hosts = await h.api('GET', '/infrastructure/hosts');
    const host = hosts.hosts.find((x: any) => x.name === 'i-0f1e2d3c4b5a69788');
    expect(host).toBeDefined();
    expect(host.sources).toContain('aws');
    expect(host.tags).toMatchObject({ region: 'us-east-1', aws_account: ACCOUNT });
  });

  it('counts a corrupt OpenTelemetry record as invalid', async () => {
    const good = otelRecord([{ namespace: 'AWS/EBS', metric: 'VolumeReadOps', dimensions: { VolumeId: 'vol-1' }, unit: 'Count', start: minute(), count: 1, sum: 7, min: 7, max: 7 }]);
    const res = await deliver([good.subarray(0, good.length - 9)], { attributes: { opsvorn_type: 'metric_stream' } });
    expect(res.statusCode).toBe(200);
    expect(metricSink.samples).toHaveLength(0);
    expect((await h.api('GET', '/aws/activity')).firehose.lastError).toMatch(/OpenTelemetry/);
  });
});

describe('CloudWatch Logs subscriptions', () => {
  const t0 = Date.now() - 60_000;
  const id1 = '8f507cfc-0a51-4f43-9a3c-5ea2e2a8b1c4';
  const id2 = '0c1a2b3c-4d5e-4f60-8a9b-0c1d2e3f4a5b';

  it('maps Lambda text logs, REPORT lines and enhanced metrics', async () => {
    const stream = '2024/10/27/[$LATEST]3f0e1c2d4b5a69788f7e6d5c4b3a2918';
    const payload = cwl('/aws/lambda/checkout', stream, [
      [t0, 'INIT_START Runtime Version: nodejs:20.v13\tRuntime Version ARN: arn:aws:lambda:us-east-1::runtime:0b1c2d\n'],
      [t0 + 1, `START RequestId: ${id1} Version: 7\n`],
      [t0 + 2, `2024-10-27T19:17:45.586Z\t${id1}\tINFO\tcharging card {"amount":42}\n`],
      [t0 + 3, `2024-10-27T19:17:45.600Z\t${id1}\tERROR\tInvoke Error \t{"errorType":"CardError","errorMessage":"card declined","stack":["CardError: card declined","    at charge (/var/task/index.js:3:9)"]}\n`],
      [t0 + 4, `END RequestId: ${id1}\n`],
      [t0 + 5, `REPORT RequestId: ${id1}\tDuration: 812.31 ms\tBilled Duration: 813 ms\tMemory Size: 512 MB\tMax Memory Used: 92 MB\tInit Duration: 241.17 ms\t\nXRAY TraceId: 1-5759e988-bd862e3fe1be46a994272793\tSegmentId: 53995c3f42cd8ad8\tSampled: true\t\n`],
      [t0 + 6, `START RequestId: ${id2} Version: 7\n`],
      [t0 + 7, `2024-10-27T19:17:50.000Z ${id2} Task timed out after 3.00 seconds\n`],
      [t0 + 8, `END RequestId: ${id2}\n`],
      [t0 + 9, `REPORT RequestId: ${id2}\tDuration: 3000.00 ms\tBilled Duration: 3000 ms\tMemory Size: 512 MB\tMax Memory Used: 120 MB\t\n`],
    ]);
    const res = await deliver([payload, cwl('/aws/lambda/checkout', stream, [], 'CONTROL_MESSAGE')]);
    expect(res.statusCode).toBe(200);

    expect(stores.logs).toHaveLength(10);
    for (const log of stores.logs) expect(log).toMatchObject({ service: 'checkout', source: 'lambda', tags: { aws_account: ACCOUNT, region: 'us-east-1' } });
    const byMessage = (prefix: string) => stores.logs.find((l) => l.message.startsWith(prefix))!;
    const info = byMessage('charging card');
    expect(info.status).toBe('info');
    // Lambda's trailing newline is not part of the message.
    expect(info.message).toBe('charging card {"amount":42}');
    expect((info.attributes as any).lambda).toEqual({ request_id: id1, function_name: 'checkout' });
    expect((info.attributes as any).aws.awslogs).toEqual({ logGroup: '/aws/lambda/checkout', logStream: stream, owner: ACCOUNT });
    const failure = byMessage('Invoke Error');
    expect(failure).toMatchObject({ status: 'error', message: 'Invoke Error: CardError: card declined' });
    expect((failure.attributes as any).error).toMatchObject({ kind: 'CardError', message: 'card declined', stack: expect.stringContaining('at charge') });
    const report = byMessage(`REPORT RequestId: ${id1}`);
    expect(report).toMatchObject({ status: 'error', traceId: '5759e988bd862e3fe1be46a994272793' });
    // Without the tab Lambda puts after every field.
    expect(report.message).toBe(
      `REPORT RequestId: ${id1}\tDuration: 812.31 ms\tBilled Duration: 813 ms\tMemory Size: 512 MB\tMax Memory Used: 92 MB\tInit Duration: 241.17 ms\nXRAY TraceId: 1-5759e988-bd862e3fe1be46a994272793\tSegmentId: 53995c3f42cd8ad8\tSampled: true`,
    );
    expect((report.attributes as any).lambda).toMatchObject({ duration_ms: 812.31, billed_duration_ms: 813, max_memory_used_mb: 92, memory_size_mb: 512, init_duration_ms: 241.17, cold_start: true });
    expect(byMessage('2024-10-27T19:17:50.000Z').status).toBe('error');

    const invocations = sample(M.invocations);
    expect(invocations).toHaveLength(2);
    const cold = invocations.find((s) => s.tags.cold_start === 'true')!;
    expect(cold.tags).toEqual({ functionname: 'checkout', memorysize: '512', cold_start: 'true', region: 'us-east-1', aws_account: ACCOUNT, runtime: 'nodejs:20.v13', executedversion: '7' });
    expect(one(M.coldStarts).value).toBe(1);
    expect(one(M.initDuration).value).toBeCloseTo(0.24117);
    expect(sample(M.duration).map((s) => s.value).sort()).toEqual([0.81231, 3]);
    expect(sample(M.errors)).toHaveLength(2);
    expect(one(M.timeouts).tags.cold_start).toBe('false');
    expect(sample(M.billedDuration).map((s) => s.value).sort()).toEqual([0.813, 3]);
    expect(sample(M.estimatedCost)[0]!.value).toBeGreaterThan(0);
    expect(sample(M.maxMemoryUsed).map((s) => s.unit)).toEqual(['mebibyte', 'mebibyte']);
  });

  it('maps the Lambda JSON log format (platform events and application logs)', async () => {
    const id = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
    const tracing = { spanId: '54565fb41ac79632', type: 'X-Amzn-Trace-Id', value: 'Root=1-62e900b2-710d76f009d6e7785905449a;Parent=0efbd19962d95b05;Sampled=1' };
    const payload = cwl('/aws/lambda/us-east-1.edge-auth', 'stream-1', [
      [t0, JSON.stringify({ time: '2024-10-27T19:17:45.000Z', type: 'platform.initStart', record: { initializationType: 'on-demand', phase: 'init', runtimeVersion: 'python:3.12.v20' } })],
      [t0 + 1, JSON.stringify({ time: '2024-10-27T19:17:45.100Z', type: 'platform.start', record: { requestId: id, version: '$LATEST', tracing } })],
      [t0 + 2, JSON.stringify({ timestamp: '2024-10-27T19:17:45.200Z', level: 'WARN', message: 'slow upstream', logger: 'root', requestId: id })],
      [t0 + 3, JSON.stringify({ time: '2024-10-27T19:17:48.000Z', type: 'platform.runtimeDone', record: { requestId: id, status: 'timeout', metrics: { durationMs: 3000 } } })],
      [t0 + 4, JSON.stringify({ time: '2024-10-27T19:17:48.001Z', type: 'platform.report', record: { requestId: id, metrics: { durationMs: 3000.5, billedDurationMs: 3000, memorySizeMB: 128, maxMemoryUsedMB: 70, initDurationMs: 180.2 }, tracing, status: 'timeout' } })],
    ]);
    expect((await deliver([payload])).statusCode).toBe(200);

    expect(stores.logs.map((l) => l.message)).toEqual([
      'INIT_START Runtime Version: python:3.12.v20',
      `START RequestId: ${id} Version: $LATEST`,
      'slow upstream',
      `END RequestId: ${id}`,
      `REPORT RequestId: ${id}\tDuration: 3000.5 ms\tBilled Duration: 3000 ms\tMemory Size: 128 MB\tMax Memory Used: 70 MB\tInit Duration: 180.2 ms\tStatus: timeout`,
    ]);
    // Lambda@Edge replicas log to /aws/lambda/us-east-1.<function>.
    expect(stores.logs.every((l) => l.service === 'edge-auth')).toBe(true);
    expect(stores.logs[2]).toMatchObject({ status: 'warn', traceId: '62e900b2710d76f009d6e7785905449a' });
    expect(stores.logs[3]!.status).toBe('error');
    expect(stores.logs[4]!.status).toBe('error');

    expect(one(M.timeouts).tags).toMatchObject({ functionname: 'edge-auth', runtime: 'python:3.12.v20', cold_start: 'true' });
    expect(one(M.errors).value).toBe(1);
    expect(one(M.duration).value).toBeCloseTo(3.0005);
  });

  it('reads failures in the Lambda JSON log format', async () => {
    const [a, b, c] = ['1b2c3d4e-0000-4a7b-8c9d-0e1f2a3b4c5d', '2b2c3d4e-0000-4a7b-8c9d-0e1f2a3b4c5d', '3b2c3d4e-0000-4a7b-8c9d-0e1f2a3b4c5d'];
    const stack = ['OrdersUnavailableError: orders-api answered 503', '    at getOrders (/var/task/orders.js:41:11)'];
    const line = (requestId: string, message: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ timestamp: new Date(t0).toISOString(), level: 'ERROR', requestId, message, ...extra });
    const report = (requestId: string, status: string) =>
      JSON.stringify({ time: new Date(t0).toISOString(), type: 'platform.report', record: { requestId, status, metrics: { durationMs: 120, billedDurationMs: 120, memorySizeMB: 512, maxMemoryUsedMB: 90 } } });
    const payload = cwl('/aws/lambda/checkout-api', 'stream-2', [
      // The runtime's report of a failed invocation, with the error's fields next to the message…
      [t0, line(a, 'Invoke Error', { errorType: 'OrdersUnavailableError', errorMessage: 'orders-api answered 503', stackTrace: stack })],
      [t0 + 1, report(a, 'error')],
      // …or formatted into it: console.error('Invoke Error', '\t{…}').
      [t0 + 2, line(b, `Invoke Error \t${JSON.stringify({ errorType: 'FetchError', errorMessage: 'socket hang up', stack: ['FetchError: socket hang up', '    at ClientRequest.<anonymous> (/var/task/node_modules/node-fetch/lib/index.js:1491:11)'] })}`)],
      [t0 + 3, report(b, 'error')],
      // console.error(err) by the function itself: an error log, but the invocation succeeded.
      [t0 + 4, line(c, { errorType: 'TypeError', errorMessage: "Cannot read properties of undefined (reading 'sku')", stackTrace: ["TypeError: Cannot read properties of undefined (reading 'sku')", '    at price (/var/task/cart.js:7:21)'] })],
      [t0 + 5, report(c, 'success')],
    ]);
    expect((await deliver([payload])).statusCode).toBe(200);

    const logs = stores.logs.filter((l) => !l.message.startsWith('REPORT'));
    expect(logs.map((l) => [l.status, l.message])).toEqual([
      ['error', 'Invoke Error: OrdersUnavailableError: orders-api answered 503'],
      ['error', 'Invoke Error: FetchError: socket hang up'],
      ['error', "TypeError: Cannot read properties of undefined (reading 'sku')"],
    ]);
    expect(logs.map((l) => (l.attributes as any).error)).toEqual([
      { kind: 'OrdersUnavailableError', message: 'orders-api answered 503', stack: stack.join('\n') },
      { kind: 'FetchError', message: 'socket hang up', stack: expect.stringContaining('node-fetch/lib/index.js') },
      { kind: 'TypeError', message: "Cannot read properties of undefined (reading 'sku')", stack: expect.stringContaining('cart.js:7:21') },
    ]);
    expect(logs[2]!.attributes).not.toHaveProperty('message');
    expect(logs.map((l) => (l.attributes as any).lambda.request_id)).toEqual([a, b, c]);
    expect(sample(M.invocations)).toHaveLength(3);
    expect(sample(M.errors)).toHaveLength(2);
  });

  it('marks out-of-memory kills', async () => {
    const id = 'f0e1d2c3-b4a5-4968-8776-655443322110';
    const payload = cwl('/aws/lambda/resize', 's', [
      [t0, `START RequestId: ${id} Version: $LATEST`],
      [t0 + 1, `${new Date(t0).toISOString()}\t${id}\tERROR\tRuntime exited with error: signal: killed\nRuntime.ExitError`],
      [t0 + 2, `REPORT RequestId: ${id}\tDuration: 950.00 ms\tBilled Duration: 950 ms\tMemory Size: 128 MB\tMax Memory Used: 128 MB\t`],
    ]);
    expect((await deliver([payload])).statusCode).toBe(200);
    expect(one(M.outOfMemory).value).toBe(1);
    expect(one(M.errors).value).toBe(1);
    expect(one(M.invocations).tags).not.toHaveProperty('executedversion');
  });

  it('maps other log groups, VPC flow logs and CloudTrail trails', async () => {
    const flow = '2 111122223333 eni-1235b8ca123456789 172.31.16.139 172.31.16.21 20641 22 6 20 4249 1418530010 1418530070 REJECT OK';
    const trail = {
      eventVersion: '1.09',
      userIdentity: { type: 'IAMUser', principalId: 'AIDA', arn: `arn:aws:iam::${ACCOUNT}:user/alice`, accountId: ACCOUNT, userName: 'alice' },
      eventTime: '2024-10-27T19:20:00Z',
      eventSource: 'ec2.amazonaws.com',
      eventName: 'TerminateInstances',
      awsRegion: 'us-east-1',
      sourceIPAddress: '203.0.113.7',
      requestParameters: { instancesSet: { items: [{ instanceId: 'i-0abc' }] } },
      responseElements: null,
      eventID: 'trail-event-1',
      readOnly: false,
      eventType: 'AwsApiCall',
      managementEvent: true,
      recipientAccountId: ACCOUNT,
    };
    const res = await deliver([
      cwl('/ecs/payments-api', 'ecs/web/0123456789abcdef', [[t0, '2024-10-27 19:17:45 ERROR [main] payment failed']]),
      cwl('/aws/rds/instance/orders-db/postgresql', 'orders-db.0', [[t0, 'LOG:  checkpoint complete']]),
      cwl('API-Gateway-Execution-Logs_a1b2c3/prod', 's', [[t0, '(f1) Method completed with status: 200']]),
      cwl('vpc-flow-logs', 'eni-1235b8ca123456789-all', [[t0, flow]]),
      cwl('aws-cloudtrail-logs-111122223333-abcd', `${ACCOUNT}_CloudTrail_us-east-1`, [[t0, JSON.stringify(trail)]]),
      cwl('/custom/app', 'host-1', [[t0, JSON.stringify({ msg: 'started', level: 30, env: 'staging', hostname: 'web-1', trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' })]]),
    ]);
    expect(res.statusCode).toBe(200);
    const bySource = (s: string) => stores.logs.find((l) => l.source === s)!;
    expect(bySource('ecs')).toMatchObject({ service: 'payments-api', status: 'error' });
    expect(bySource('rds')).toMatchObject({ service: 'orders-db', tags: { log_type: 'postgresql' } });
    expect(bySource('apigateway')).toMatchObject({ service: 'a1b2c3', tags: { stage: 'prod' } });

    const flowLog = bySource('vpc');
    expect(flowLog).toMatchObject({ service: 'vpc', timestamp: 1418530010_000, message: flow, tags: { aws_account: ACCOUNT } });
    expect((flowLog.attributes as any).network).toEqual({ client: { ip: '172.31.16.139', port: 20641 }, destination: { ip: '172.31.16.21', port: 22 }, protocol: 'tcp', bytes: 4249, packets: 20 });
    expect((flowLog.attributes as any).aws.vpc.flowlog).toMatchObject({ action: 'REJECT', interface_id: 'eni-1235b8ca123456789' });

    const trailLog = bySource('cloudtrail');
    expect(trailLog).toMatchObject({ service: 'cloudtrail', message: 'ec2:TerminateInstances i-0abc by alice', timestamp: Date.parse('2024-10-27T19:20:00Z') });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'infrastructure', source: 'aws', author: 'alice', title: 'ec2:TerminateInstances i-0abc by alice', dedupKey: 'aws:cloudtrail:trail-event-1', tags: { event_source: 'ec2', event_name: 'TerminateInstances', aws_account: ACCOUNT } });

    const custom = stores.logs.find((l) => l.source === 'cloudwatch')!;
    expect(custom).toMatchObject({ service: 'app', message: 'started', status: 'info', env: 'staging', host: 'web-1', traceId: '4bf92f3577b34da6a3ce929d0e0e4736' });
  });

  it('parses flow logs in a custom format given by opsvorn_flowlog_format', async () => {
    const format = '${version} ${vpc-id} ${srcaddr} ${dstaddr} ${srcport} ${dstport} ${protocol} ${bytes} ${action} ${log-status}';
    const res = await deliver(['5 vpc-0a1b2c 10.0.0.5 10.0.1.9 443 51544 6 1200 ACCEPT OK\n5 vpc-0a1b2c 10.0.0.6 10.0.1.9 - - 1 84 REJECT OK'], {
      attributes: { opsvorn_type: 'flowlogs', opsvorn_flowlog_format: format },
    });
    expect(res.statusCode).toBe(200);
    expect(stores.logs).toHaveLength(2);
    expect(stores.logs[0]).toMatchObject({ source: 'vpc', tags: { vpc_id: 'vpc-0a1b2c', region: 'us-east-1', aws_account: ACCOUNT } });
    expect((stores.logs[1]!.attributes as any).network).toEqual({ client: { ip: '10.0.0.6' }, destination: { ip: '10.0.1.9' }, protocol: 'icmp', bytes: 84 });
  });

  it('names logs after the tags of their log group and Lambda function', async () => {
    const byKey = new Map<string, Record<string, string>>([
      ['LogGroupName=/aws/lambda/charge', { team: 'payments', env: 'prod' }],
      ['FunctionName=charge', { service: 'billing', version: '42' }],
      ['LogGroupName=/ecs/web', { service: 'storefront', environment: 'staging', cost_center: 'cc-7' }],
    ]);
    awsState(h.opsvorn.ctx).setTagIndex(ACCOUNT, 'us-east-1', { region: 'us-east-1', loadedAt: Date.now(), byKey, resources: 3, truncated: false });
    try {
      const id = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e';
      const res = await deliver([
        cwl('/aws/lambda/charge', 's', [
          [t0, `START RequestId: ${id} Version: $LATEST`],
          [t0 + 1, JSON.stringify({ message: 'charged', service: 'charge-worker' })],
          [t0 + 2, `REPORT RequestId: ${id}\tDuration: 10.00 ms\tBilled Duration: 10 ms\tMemory Size: 128 MB\tMax Memory Used: 64 MB\t`],
        ]),
        cwl('/ecs/web', 'web/0', [[t0, 'GET / 200']]),
        cwl('/ecs/untagged', 'web/0', [[t0, 'GET / 200']]),
      ]);
      expect(res.statusCode).toBe(200);
      const lambdaLogs = stores.logs.filter((l) => l.source === 'lambda');
      expect(lambdaLogs).toHaveLength(3);
      expect(lambdaLogs[0]).toMatchObject({ service: 'billing', env: 'prod', tags: { team: 'payments', version: '42', aws_account: ACCOUNT, region: 'us-east-1' } });
      // A service named by the message itself still wins.
      expect(lambdaLogs[1]).toMatchObject({ service: 'charge-worker', env: 'prod' });
      expect(one(M.invocations).tags).toMatchObject({ functionname: 'charge', service: 'billing', env: 'prod', team: 'payments' });
      const ecs = stores.logs.filter((l) => l.source === 'ecs');
      expect(ecs[0]).toMatchObject({ service: 'storefront', env: 'staging', tags: { cost_center: 'cc-7' } });
      expect(ecs[1]).toMatchObject({ service: 'untagged', env: null });

      // The delivery's own service and env (common attributes) win over resource tags.
      stores.reset();
      await deliver([cwl('/ecs/web', 'web/0', [[t0, 'GET / 200']])], { attributes: { service: 'edge', env: 'qa' } });
      expect(stores.logs[0]).toMatchObject({ service: 'edge', env: 'qa', tags: { cost_center: 'cc-7' } });
    } finally {
      awsState(h.opsvorn.ctx).setTagIndex(ACCOUNT, 'us-east-1', { region: 'us-east-1', loadedAt: 0, byKey: new Map(), resources: 0, truncated: false });
    }
  });
});

describe('CloudTrail records', () => {
  const base = { eventVersion: '1.09', awsRegion: 'us-east-1', eventTime: '2024-10-27T19:30:00Z', eventType: 'AwsApiCall', managementEvent: true, recipientAccountId: ACCOUNT, sourceIPAddress: '203.0.113.7' };
  const deployer = { type: 'AssumedRole', arn: `arn:aws:sts::${ACCOUNT}:assumed-role/deployer/github-actions`, accountId: ACCOUNT };

  it('turns successful management writes into change events and logs every record', async () => {
    const records = [
      { ...base, eventSource: 'lambda.amazonaws.com', eventName: 'UpdateFunctionCode20150331v2', userIdentity: deployer, requestParameters: { functionName: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:checkout`, publish: true }, readOnly: false, eventID: 'ct-1' },
      { ...base, eventSource: 'ecs.amazonaws.com', eventName: 'UpdateService', userIdentity: deployer, requestParameters: { cluster: 'prod', service: 'payments-api', taskDefinition: 'payments-api:42' }, readOnly: false, eventID: 'ct-2' },
      { ...base, eventSource: 'ec2.amazonaws.com', eventName: 'DescribeInstances', userIdentity: deployer, readOnly: true, eventID: 'ct-3' },
      { ...base, eventSource: 'monitoring.amazonaws.com', eventName: 'PutMetricData', userIdentity: deployer, readOnly: false, eventID: 'ct-4' },
      { ...base, eventSource: 'iam.amazonaws.com', eventName: 'AttachRolePolicy', userIdentity: deployer, requestParameters: { roleName: 'admin' }, errorCode: 'AccessDenied', errorMessage: 'not allowed', readOnly: false, eventID: 'ct-5' },
      { ...base, eventSource: 'autoscaling.amazonaws.com', eventName: 'UpdateAutoScalingGroup', userIdentity: { type: 'AWSService', invokedBy: 'autoscaling.amazonaws.com' }, readOnly: false, eventID: 'ct-6' },
      { ...base, eventSource: 's3.amazonaws.com', eventName: 'PutBucketPolicy', userIdentity: { type: 'Root', arn: `arn:aws:iam::${ACCOUNT}:root` }, requestParameters: { bucketName: 'audit-logs' }, readOnly: false, eventID: 'ct-7' },
    ];
    // A trail's S3 file shape ({"Records":[…]}) and a bare record (an EventBridge-less delivery).
    const res = await deliver([JSON.stringify({ Records: records.slice(0, 6) }), JSON.stringify(records[6])]);
    expect(res.statusCode).toBe(200);
    expect(stores.logs).toHaveLength(7);
    expect(stores.logs.find((l) => l.message.includes('AttachRolePolicy'))).toMatchObject({ status: 'error', message: 'iam:AttachRolePolicy admin by github-actions failed: AccessDenied (not allowed)' });

    expect(changes.map((c) => [c.kind, c.title, c.service ?? null])).toEqual([
      ['deployment', 'lambda:UpdateFunctionCode20150331v2 checkout by github-actions', 'checkout'],
      ['deployment', 'ecs:UpdateService payments-api by github-actions', 'payments-api'],
      ['config', 's3:PutBucketPolicy audit-logs by root', null],
    ]);
    expect(changes[0]).toMatchObject({
      source: 'aws',
      author: 'github-actions',
      dedupKey: 'aws:cloudtrail:ct-1',
      url: expect.stringContaining('ct-1'),
      text: expect.stringContaining('from 203.0.113.7'),
      tags: { region: 'us-east-1', aws_account: ACCOUNT, event_source: 'lambda', event_name: 'UpdateFunctionCode20150331v2' },
    });
  });
});
