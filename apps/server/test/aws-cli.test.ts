import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AWS_CHANGE_EVENT_DETAIL_TYPES, AWS_CHANGE_EVENT_SOURCES, AWS_CLOUDTRAIL_NOISY_WRITES, AWS_POLLING_ACTIONS } from '../src/shared/aws';

// deploy/aws/opsvorn-aws-setup.sh run against a fake `aws` executable (test/fixtures/aws/bin/aws) that
// records every call on fd 3.
const script = fileURLToPath(new URL('../../../deploy/aws/opsvorn-aws-setup.sh', import.meta.url));
const stubBin = fileURLToPath(new URL('./fixtures/aws/bin', import.meta.url));
const ACCOUNT = '123456789012';
const URL_ = 'https://opsvorn.example.com';
const WEBHOOK = `${URL_}/api/v1/integrations/tok_123/cloudwatch`;

interface Call {
  region: string;
  service: string;
  op: string;
  argv: string[];
  opt: Record<string, string>;
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  calls: Call[];
}

function parseCall(argv: string[]): Call {
  const [, region, service, op, ...rest] = argv;
  const opt: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) continue;
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      opt[a.slice(2)] = next;
      i++;
    } else opt[a.slice(2)] = '';
  }
  return { region: region!, service: service!, op: op!, argv, opt };
}

function run(env: Record<string, string>, action?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', action ? [script, action] : [script], {
      env: { PATH: `${stubBin}:${process.env.PATH ?? '/usr/bin:/bin'}`, ...env },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const log: Buffer[] = [];
    child.stdout!.on('data', (b: Buffer) => out.push(b));
    child.stderr!.on('data', (b: Buffer) => err.push(b));
    (child.stdio[3] as Readable).on('data', (b: Buffer) => log.push(b));
    child.on('error', reject);
    child.on('close', (code) => {
      const calls = Buffer.concat(log)
        .toString('utf8')
        .split('\n')
        .filter((l) => l.startsWith('AWSCALL '))
        .map((l) => parseCall(JSON.parse(l.slice(8)) as string[]));
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), calls });
    });
  });
}

const base = { AWS_REGION: 'eu-west-1', OPSVORN_URL: URL_, OPSVORN_INGEST_KEY: 'vgi_test' };
const find = (r: Run, service: string, op: string) => r.calls.filter((c) => c.service === service && c.op === op);
const one = (r: Run, service: string, op: string, pred: (c: Call) => boolean = () => true) => {
  const found = find(r, service, op).filter(pred);
  expect(found, `${service} ${op}`).toHaveLength(1);
  return found[0]!;
};
const json = (v: string | undefined) => JSON.parse(v ?? 'null');
const mutating = (r: Run) => r.calls.filter((c) => c.service !== 'sts');

describe.skipIf(process.platform === 'win32')('opsvorn-aws-setup.sh', () => {
  it('creates every resource with valid JSON arguments', async () => {
    const r = await run({
      ...base,
      OPSVORN_PRINCIPAL_ARN: 'arn:aws:iam::111122223333:role/opsvorn-server',
      OPSVORN_EXTERNAL_ID: 'ext"id\\x',
      OPSVORN_INCLUDE_NAMESPACES: 'AWS/EC2,AWS/Lambda',
      OPSVORN_PERCENTILES: 'true',
      OPSVORN_LOG_GROUPS: '/aws/lambda/a,/aws/lambda/b',
      OPSVORN_LOG_FILTER_PATTERN: '{ $.level = "error" }',
      OPSVORN_ALARM_WEBHOOK_URL: WEBHOOK,
      OPSVORN_EVENTS: 'true',
      OPSVORN_CLOUDTRAIL_WRITES: 'true',
    });
    expect(r.stderr).not.toContain('unhandled');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Opsvorn is set up in eu-west-1 (${ACCOUNT})`);
    expect(r.stdout).toContain(`arn:aws:iam::${ACCOUNT}:role/opsvorn-polling`);
    expect(r.calls.every((c) => c.argv[0] === '--region' && c.region === 'eu-west-1')).toBe(true);
    for (const c of r.calls) {
      for (const [k, v] of Object.entries(c.opt)) if (k !== 'filter-pattern' && /^[[{]/.test(v)) expect(() => JSON.parse(v), `${c.service} ${c.op} --${k}`).not.toThrow();
    }

    const pollingTrust = json(one(r, 'iam', 'create-role', (c) => c.opt['role-name'] === 'opsvorn-polling').opt['assume-role-policy-document']);
    expect(pollingTrust.Statement[0].Principal.AWS).toBe('arn:aws:iam::111122223333:role/opsvorn-server');
    expect(pollingTrust.Statement[0].Condition.StringEquals['sts:ExternalId']).toBe('ext"id\\x');
    const pollingPolicy = json(one(r, 'iam', 'put-role-policy', (c) => c.opt['role-name'] === 'opsvorn-polling').opt['policy-document']);
    expect(pollingPolicy.Statement[0].Action).toEqual([...AWS_POLLING_ACTIONS]);

    expect(find(r, 's3api', 'create-bucket')[0]!.opt).toMatchObject({ bucket: `opsvorn-failed-${ACCOUNT}-eu-west-1`, 'create-bucket-configuration': 'LocationConstraint=eu-west-1' });
    const streams = find(r, 'firehose', 'create-delivery-stream');
    expect(streams.map((c) => c.opt['delivery-stream-name'])).toEqual(['opsvorn-metrics', 'opsvorn-logs']);
    for (const [i, type] of ['metrics', 'cloudwatch_logs'].entries()) {
      const cfg = json(streams[i]!.opt['http-endpoint-destination-configuration']);
      expect(cfg.EndpointConfiguration).toEqual({ Url: `${URL_}/aws/firehose`, Name: 'Opsvorn', AccessKey: 'vgi_test' });
      expect(cfg.RequestConfiguration).toEqual({ ContentEncoding: 'GZIP', CommonAttributes: [{ AttributeName: 'opsvorn_type', AttributeValue: type }] });
      expect(cfg.S3BackupMode).toBe('FailedDataOnly');
      expect(cfg.S3Configuration.BucketARN).toBe(`arn:aws:s3:::opsvorn-failed-${ACCOUNT}-eu-west-1`);
      expect(cfg.RoleARN).toBe(`arn:aws:iam::${ACCOUNT}:role/opsvorn-firehose-eu-west-1`);
    }

    const stream = one(r, 'cloudwatch', 'put-metric-stream').opt;
    expect(stream['firehose-arn']).toBe(`arn:aws:firehose:eu-west-1:${ACCOUNT}:deliverystream/opsvorn-metrics`);
    expect(stream['output-format']).toBe('opentelemetry1.0');
    expect(json(stream['include-filters'])).toEqual([{ Namespace: 'AWS/EC2' }, { Namespace: 'AWS/Lambda' }]);
    expect(stream['exclude-filters']).toBeUndefined();
    const stats = json(stream['statistics-configurations']);
    expect(stats[0].AdditionalStatistics).toEqual(['p50', 'p90', 'p95', 'p99']);
    expect(stats[0].IncludeMetrics).toContainEqual({ Namespace: 'AWS/Lambda', MetricName: 'Duration' });

    const filters = find(r, 'logs', 'put-subscription-filter');
    expect(filters.map((c) => c.opt['log-group-name'])).toEqual(['/aws/lambda/a', '/aws/lambda/b']);
    for (const f of filters) {
      expect(f.opt['filter-pattern']).toBe('{ $.level = "error" }');
      expect(f.opt['destination-arn']).toBe(`arn:aws:firehose:eu-west-1:${ACCOUNT}:deliverystream/opsvorn-logs`);
      expect(f.opt['role-arn']).toBe(`arn:aws:iam::${ACCOUNT}:role/opsvorn-logs-eu-west-1`);
    }
    expect(find(r, 'logs', 'put-account-policy')).toHaveLength(0);

    const sub = one(r, 'sns', 'subscribe').opt;
    expect(sub).toMatchObject({ 'topic-arn': `arn:aws:sns:eu-west-1:${ACCOUNT}:opsvorn-alarms`, protocol: 'https', 'notification-endpoint': WEBHOOK });
    expect(json(json(sub.attributes).DeliveryPolicy).healthyRetryPolicy.numRetries).toBe(20);

    const auth = json(one(r, 'events', 'create-connection').opt['auth-parameters']);
    expect(auth).toEqual({ ApiKeyAuthParameters: { ApiKeyName: 'X-Opsvorn-Key', ApiKeyValue: 'vgi_test' } });
    expect(one(r, 'events', 'create-api-destination').opt).toMatchObject({ name: 'opsvorn-events', 'invocation-endpoint': `${URL_}/aws/events`, 'http-method': 'POST' });
    const changes = json(one(r, 'events', 'put-rule', (c) => c.opt.name === 'opsvorn-changes').opt['event-pattern']);
    expect(changes.source).toEqual([...AWS_CHANGE_EVENT_SOURCES]);
    expect(changes['detail-type']).toEqual([...AWS_CHANGE_EVENT_DETAIL_TYPES]);
    const trail = json(one(r, 'events', 'put-rule', (c) => c.opt.name === 'opsvorn-cloudtrail').opt['event-pattern']);
    expect(trail['detail-type']).toEqual(['AWS API Call via CloudTrail']);
    expect(trail.detail.readOnly).toEqual([false]);
    expect(trail.detail.eventName[0]['anything-but']).toEqual([...AWS_CLOUDTRAIL_NOISY_WRITES]);
    const targets = find(r, 'events', 'put-targets');
    expect(targets.map((c) => c.opt.rule)).toEqual(['opsvorn-changes', 'opsvorn-cloudtrail']);
    expect(json(targets[0]!.opt.targets)[0]).toMatchObject({
      Id: 'opsvorn',
      Arn: `arn:aws:events:eu-west-1:${ACCOUNT}:api-destination/opsvorn-events/4b5a6978`,
      RoleArn: `arn:aws:iam::${ACCOUNT}:role/opsvorn-events-eu-west-1`,
    });
  });

  it('updates existing resources in place', async () => {
    const r = await run({
      ...base,
      AWS_STUB_EXISTING: '1',
      OPSVORN_PREFIX: 'Prod',
      OPSVORN_METRIC_FORMAT: 'json',
      OPSVORN_EXCLUDE_NAMESPACES: 'AWS/Usage',
      OPSVORN_ALL_LOG_GROUPS: 'true',
      OPSVORN_LOG_FILTER_PATTERN: '?ERROR ?"Task timed out"',
      OPSVORN_EVENTS: 'true',
    });
    expect(r.stderr).not.toContain('unhandled');
    expect(r.code).toBe(0);
    expect(find(r, 'iam', 'create-role')).toHaveLength(0);
    expect(find(r, 'iam', 'update-assume-role-policy').map((c) => c.opt['role-name'])).toEqual([
      'Prod-firehose-eu-west-1',
      'Prod-stream-eu-west-1',
      'Prod-logs-eu-west-1',
      'Prod-events-eu-west-1',
    ]);
    expect(find(r, 's3api', 'create-bucket')).toHaveLength(0);
    expect(find(r, 's3api', 'put-bucket-policy')[0]!.opt.bucket).toBe(`prod-failed-${ACCOUNT}-eu-west-1`);
    expect(find(r, 'firehose', 'create-delivery-stream')).toHaveLength(0);
    const updates = find(r, 'firehose', 'update-destination');
    expect(updates.map((c) => c.opt['delivery-stream-name'])).toEqual(['Prod-metrics', 'Prod-logs']);
    for (const u of updates) {
      expect(u.opt).toMatchObject({ 'current-delivery-stream-version-id': '7', 'destination-id': 'destinationId-000000000001' });
      const cfg = json(u.opt['http-endpoint-destination-update']);
      expect(cfg.S3Update.BucketARN).toBe(`arn:aws:s3:::prod-failed-${ACCOUNT}-eu-west-1`);
      expect(cfg.S3Configuration).toBeUndefined();
    }
    const stream = one(r, 'cloudwatch', 'put-metric-stream').opt;
    expect(stream['output-format']).toBe('json');
    expect(json(stream['exclude-filters'])).toEqual([{ Namespace: 'AWS/Usage' }]);
    expect(stream['include-filters']).toBeUndefined();
    expect(stream['statistics-configurations']).toBeUndefined();

    const policy = one(r, 'logs', 'put-account-policy').opt;
    expect(policy).toMatchObject({ 'policy-name': 'Prod-logs', 'policy-type': 'SUBSCRIPTION_FILTER_POLICY', scope: 'ALL' });
    expect(policy['selection-criteria']).toBe('LogGroupName NOT IN ["/aws/kinesisfirehose/Prod"]');
    expect(json(policy['policy-document'])).toEqual({
      DestinationArn: `arn:aws:firehose:eu-west-1:${ACCOUNT}:deliverystream/Prod-logs`,
      RoleArn: `arn:aws:iam::${ACCOUNT}:role/Prod-logs-eu-west-1`,
      FilterPattern: '?ERROR ?"Task timed out"',
    });
    expect(find(r, 'logs', 'put-subscription-filter')).toHaveLength(0);

    expect(find(r, 'events', 'create-connection')).toHaveLength(0);
    expect(one(r, 'events', 'update-connection').opt.name).toBe('Prod-events');
    expect(one(r, 'events', 'update-api-destination').opt.name).toBe('Prod-events');
    // The CloudTrail rule is off: a rule left by an earlier run is removed.
    expect(one(r, 'events', 'delete-rule').opt.name).toBe('Prod-cloudtrail');
    expect(find(r, 'sns', 'create-topic')).toHaveLength(0);
  });

  it('deletes everything but the bucket and tolerates missing resources', async () => {
    const env = { ...base, OPSVORN_LOG_GROUPS: '/aws/lambda/a,/aws/lambda/b', OPSVORN_PRINCIPAL_ARN: 'arn:aws:iam::111122223333:role/opsvorn-server' };
    const r = await run(env, 'delete');
    expect(r.stderr).not.toContain('unhandled');
    expect(r.code).toBe(0);
    expect(find(r, 's3api', 'delete-bucket')).toHaveLength(0);
    expect(find(r, 'events', 'delete-rule').map((c) => c.opt.name)).toEqual(['opsvorn-changes', 'opsvorn-cloudtrail']);
    expect(one(r, 'sns', 'delete-topic').opt['topic-arn']).toBe(`arn:aws:sns:eu-west-1:${ACCOUNT}:opsvorn-alarms`);
    expect(find(r, 'logs', 'delete-subscription-filter').map((c) => c.opt['log-group-name'])).toEqual(['/aws/lambda/a', '/aws/lambda/b']);
    expect(find(r, 'firehose', 'delete-delivery-stream').map((c) => c.opt['delivery-stream-name'])).toEqual(['opsvorn-metrics', 'opsvorn-logs']);
    expect(find(r, 'iam', 'delete-role').map((c) => c.opt['role-name'])).toEqual([
      'opsvorn-events-eu-west-1',
      'opsvorn-logs-eu-west-1',
      'opsvorn-stream-eu-west-1',
      'opsvorn-firehose-eu-west-1',
      'opsvorn-polling',
    ]);
    expect(r.stderr).toContain(`s3://opsvorn-failed-${ACCOUNT}-eu-west-1`);

    const again = await run({ ...env, AWS_STUB_MISSING: '1' }, 'delete');
    expect(again.code).toBe(0);
    expect(find(again, 'iam', 'delete-role')).toHaveLength(0);
    expect(find(again, 'cloudwatch', 'delete-metric-stream')).toHaveLength(1);
  });

  it('rejects bad settings before changing anything', async () => {
    const cases: Array<[Record<string, string>, string, string?]> = [
      [{ ...base, AWS_REGION: '' }, 'set AWS_REGION'],
      [base, "unknown action 'destroy'", 'destroy'],
      [{ ...base, OPSVORN_PREFIX: '9lives' }, 'OPSVORN_PREFIX must be'],
      [{ ...base, OPSVORN_URL: `${URL_}/` }, 'OPSVORN_URL must be an https URL'],
      [{ ...base, OPSVORN_URL: 'http://opsvorn.example.com' }, 'OPSVORN_URL must be an https URL'],
      [{ ...base, OPSVORN_INGEST_KEY: '' }, 'set OPSVORN_INGEST_KEY'],
      [{ ...base, OPSVORN_METRIC_FORMAT: 'csv' }, 'OPSVORN_METRIC_FORMAT must be'],
      [{ ...base, OPSVORN_INCLUDE_NAMESPACES: 'AWS/EC2', OPSVORN_EXCLUDE_NAMESPACES: 'AWS/S3' }, 'not both'],
      [{ ...base, OPSVORN_ALARM_WEBHOOK_URL: 'opsvorn.example.com/hook' }, 'OPSVORN_ALARM_WEBHOOK_URL must be'],
      [{ ...base, OPSVORN_PRINCIPAL_ARN: 'arn:aws:iam::111122223333:root' }, 'set OPSVORN_EXTERNAL_ID'],
      [{ ...base, OPSVORN_LOG_GROUPS: 'a', OPSVORN_LOG_FILTER_PATTERN: 'ERROR\nWARN' }, 'must be a single line'],
    ];
    const runs = await Promise.all(cases.map(([env, , action]) => run(env, action)));
    runs.forEach((r, i) => {
      expect(r.code, cases[i]![1]).toBe(1);
      expect(r.stderr).toContain(cases[i]![1]);
      expect(mutating(r)).toEqual([]);
    });
  }, 60_000);
});
