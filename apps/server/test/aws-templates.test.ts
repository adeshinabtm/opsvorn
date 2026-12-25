// deploy/aws (CloudFormation, Terraform, AWS CLI script) stays in sync with the copy the API serves
// and with the setup snippets the wizard generates.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml, type Tags } from 'yaml';
import {
  AWS_CHANGE_EVENT_DETAIL_TYPES,
  AWS_CHANGE_EVENT_SOURCES,
  AWS_CLOUDTRAIL_NOISY_WRITES,
  type AwsSetupOptions,
  awsCliCommands,
  awsCloudFormationCommands,
  awsStackParameters,
  awsTerraformConfig,
  estimateAwsCost,
} from '../src/shared/aws';
import { AWS_TEMPLATE_FILES } from '../src/telemetry/aws/templates.generated';
import { AWS_TEMPLATES, awsTemplate } from '../src/telemetry/aws/templates';

const DEPLOY = fileURLToPath(new URL('../../../deploy/aws/', import.meta.url));
const read = (name: string) => readFileSync(DEPLOY + name, 'utf8');

/** CloudFormation short-form intrinsics (!Ref, !If…) as their long forms. */
const INTRINSICS = ['And', 'Base64', 'Cidr', 'Condition', 'Equals', 'FindInMap', 'GetAtt', 'GetAZs', 'If', 'ImportValue', 'Join', 'Not', 'Or', 'Ref', 'Select', 'Split', 'Sub'];
const cfnTags: Tags = INTRINSICS.flatMap((name) => {
  const key = name === 'Ref' || name === 'Condition' ? name : `Fn::${name}`;
  return [
    { tag: `!${name}`, resolve: (v: string) => ({ [key]: name === 'GetAtt' ? v.split('.') : v }) },
    { tag: `!${name}`, collection: 'seq' as const, resolve: (seq: { toJSON(): unknown }) => ({ [key]: seq.toJSON() }) },
    { tag: `!${name}`, collection: 'map' as const, resolve: (map: { toJSON(): unknown }) => ({ [key]: map.toJSON() }) },
  ];
}) as Tags;

type Cfn = { Parameters: Record<string, { Type: string; Default?: unknown; AllowedValues?: unknown[] }>; Resources: Record<string, { Type: string; Properties: any }> };
const cfn = parseYaml(read('opsvorn-aws.yaml'), { customTags: cfnTags }) as Cfn;
const variables = read('terraform/variables.tf');
const mainTf = read('terraform/main.tf');
const script = read('opsvorn-aws-setup.sh');

const options: AwsSetupOptions = {
  opsvornUrl: 'https://opsvorn.example.com/',
  ingestKey: 'vgi_test',
  regions: ['us-east-1', 'eu-west-1'],
  stackName: 'opsvorn',
  pollingRole: true,
  principalArn: 'arn:aws:iam::111122223333:role/opsvorn-server',
  externalId: 'opsvorn-ext',
  metricStream: true,
  metricStreamFormat: 'opentelemetry1.0',
  namespaceFilter: 'include',
  namespaces: ['AWS/Lambda', 'AWS/SQS'],
  percentiles: true,
  logs: true,
  logGroups: ['/aws/lambda/checkout'],
  allLogGroups: false,
  logFilterPattern: '-"DEBUG"',
  alarms: true,
  alarmWebhookUrl: 'https://opsvorn.example.com/api/v1/integrations/tok/cloudwatch',
  events: true,
  cloudTrailWrites: true,
};

describe('deploy/aws templates', () => {
  it('embeds the same files as deploy/aws (run scripts/aws-templates.ts after changing them)', () => {
    const onDisk = ['opsvorn-aws.yaml', 'opsvorn-aws-setup.sh', ...readdirSync(`${DEPLOY}terraform`).filter((f) => f.endsWith('.tf')).map((f) => `terraform/${f}`)].sort();
    expect(Object.keys(AWS_TEMPLATE_FILES).sort()).toEqual(onDisk);
    for (const name of onDisk) expect(AWS_TEMPLATE_FILES[name], name).toBe(read(name));
    for (const t of AWS_TEMPLATES) expect(awsTemplate(t.route)?.body, t.route).toBe(read(t.name));
    expect(awsTemplate('terraform/../opsvorn-aws.yaml')).toBeNull();
  });

  it('CloudFormation declares every parameter the wizard passes, with allowed values', () => {
    for (const region of options.regions) {
      for (const [key, value] of awsStackParameters(options, region)) {
        const p = cfn.Parameters[key];
        expect(p, key).toBeDefined();
        if (p!.AllowedValues) expect(p!.AllowedValues.map(String), key).toContain(value);
      }
    }
    // The polling role is only created in the first region.
    expect(Object.fromEntries(awsStackParameters(options, 'eu-west-1')).CreatePollingRole).toBe('false');
    expect(awsCloudFormationCommands(options)).toContain("'LogFilterPattern=-\"DEBUG\"'");
    expect(cfn.Parameters.IngestKey).toMatchObject({ Type: 'String' });
  });

  it('forwards the same change events everywhere', () => {
    const rule = cfn.Resources.ChangeEventsRule!.Properties.EventPattern;
    expect(rule.source).toEqual([...AWS_CHANGE_EVENT_SOURCES]);
    expect(rule['detail-type']).toEqual([...AWS_CHANGE_EVENT_DETAIL_TYPES]);
    const trail = cfn.Resources.CloudTrailWritesRule!.Properties.EventPattern;
    expect(trail.detail.eventName[0]['anything-but']).toEqual([...AWS_CLOUDTRAIL_NOISY_WRITES]);

    const quoted = (list: readonly string[]) => list.map((s) => `"${s}"`);
    for (const s of quoted(AWS_CHANGE_EVENT_SOURCES)) {
      expect(mainTf).toContain(s);
      expect(script).toContain(s);
    }
    for (const s of quoted(AWS_CHANGE_EVENT_DETAIL_TYPES)) {
      expect(mainTf).toContain(s);
      expect(script).toContain(s);
    }
    expect(script).toContain(`CLOUDTRAIL_NOISY_WRITES='${quoted(AWS_CLOUDTRAIL_NOISY_WRITES).join(',')}'`);
    for (const s of quoted(AWS_CLOUDTRAIL_NOISY_WRITES)) expect(mainTf).toContain(s);
  });

  it('the Terraform snippet only sets variables the module declares', () => {
    for (const filter of ['include', 'exclude'] as const) {
      const config = awsTerraformConfig({ ...options, namespaceFilter: filter, allLogGroups: filter === 'exclude' });
      const blocks = config
        .split(/^module "/m)
        .slice(1)
        .map((b) => b.slice(0, b.indexOf('\n}')));
      expect(blocks).toHaveLength(2);
      for (const block of blocks) {
        const attrs = [...block.matchAll(/^ {2}([a-z_]+)\s+=/gm)].map((m) => m[1]!).filter((a) => a !== 'source' && a !== 'providers');
        for (const a of attrs) expect(variables, a).toMatch(new RegExp(`^variable "${a}" \\{`, 'm'));
      }
      expect(config).toMatch(/create_polling_role += true/);
      expect(config).toMatch(/create_polling_role += false/);
    }
  });

  it('the CLI snippet only sets variables the script reads', () => {
    const commands = awsCliCommands({ ...options, namespaceFilter: 'exclude' }) + awsCliCommands(options);
    const vars = new Set([...commands.matchAll(/^(?:\s*)([A-Z_]+)=/gm)].map((m) => m[1]!));
    expect(vars.size).toBeGreaterThan(10);
    for (const v of vars) expect(script, v).toMatch(new RegExp(`\\$\\{?${v}\\b`));
    expect(commands).toContain(`OPSVORN_LOG_FILTER_PATTERN='-"DEBUG"'`);
  });
});

describe('AWS cost estimate', () => {
  it('prices metric streams, percentiles and their Firehose delivery', () => {
    // 1,000 metrics × 43,200 minutes = 43.2M updates × $0.003 per 1,000; 43.2M × 350 bytes = 15.12 GB × $0.029.
    const otel = estimateAwsCost({ metrics: 1000, collection: 'stream' });
    expect(otel.lines.map((l) => [l.label, l.usd])).toEqual([
      ['CloudWatch Metric Streams', 129.6],
      ['Data Firehose (metrics)', 0.44],
    ]);
    expect(otel.totalUsd).toBe(130.04);

    // JSON is bigger on the wire; 200 percentile statistics add 8.64M updates.
    const json = estimateAwsCost({ metrics: 1000, collection: 'stream', streamFormat: 'json', extraStatistics: 200 });
    expect(json.lines.map((l) => [l.label, l.usd])).toEqual([
      ['CloudWatch Metric Streams', 129.6],
      ['Extra statistics (percentiles)', 25.92],
      ['Data Firehose (metrics)', 0.9],
    ]);
  });

  it('prices polling by the statistics GetMetricData requests', () => {
    // 1,000 metrics × 4 statistics × 8,640 polls a month × $0.01 per 1,000.
    expect(estimateAwsCost({ metrics: 1000, collection: 'poll', periodSeconds: 300 })).toMatchObject({ lines: [{ label: 'CloudWatch GetMetricData' }], totalUsd: 345.6 });
    // Polling more often costs more, but never more often than every minute.
    expect(estimateAwsCost({ metrics: 1000, collection: 'poll', periodSeconds: 10 }).totalUsd).toBe(1728);
  });

  it('prices only the logs when metrics are not collected', () => {
    expect(estimateAwsCost({ metrics: 5000, collection: 'none', logsGbPerMonth: 10 })).toEqual({
      lines: [{ label: 'Data Firehose (logs)', detail: '10 GB × $0.029 per GB', usd: 0.29 }],
      totalUsd: 0.29,
    });
    expect(estimateAwsCost({ metrics: 0, collection: 'none' })).toEqual({ lines: [], totalUsd: 0 });
  });
});
