// Amazon Web Services: regions, CloudWatch namespaces and metric naming, pricing, setup snippets
// (CloudFormation, Terraform, AWS CLI) and API types, shared by the server and the AWS Cloud page.

// ---------------------------------------------------------------- regions & partitions

export interface AwsRegionInfo {
  code: string;
  name: string;
}

export const AWS_REGIONS: AwsRegionInfo[] = [
  { code: 'us-east-1', name: 'US East (N. Virginia)' },
  { code: 'us-east-2', name: 'US East (Ohio)' },
  { code: 'us-west-1', name: 'US West (N. California)' },
  { code: 'us-west-2', name: 'US West (Oregon)' },
  { code: 'af-south-1', name: 'Africa (Cape Town)' },
  { code: 'ap-east-1', name: 'Asia Pacific (Hong Kong)' },
  { code: 'ap-east-2', name: 'Asia Pacific (Taipei)' },
  { code: 'ap-south-1', name: 'Asia Pacific (Mumbai)' },
  { code: 'ap-south-2', name: 'Asia Pacific (Hyderabad)' },
  { code: 'ap-southeast-1', name: 'Asia Pacific (Singapore)' },
  { code: 'ap-southeast-2', name: 'Asia Pacific (Sydney)' },
  { code: 'ap-southeast-3', name: 'Asia Pacific (Jakarta)' },
  { code: 'ap-southeast-4', name: 'Asia Pacific (Melbourne)' },
  { code: 'ap-southeast-5', name: 'Asia Pacific (Malaysia)' },
  { code: 'ap-southeast-7', name: 'Asia Pacific (Thailand)' },
  { code: 'ap-northeast-1', name: 'Asia Pacific (Tokyo)' },
  { code: 'ap-northeast-2', name: 'Asia Pacific (Seoul)' },
  { code: 'ap-northeast-3', name: 'Asia Pacific (Osaka)' },
  { code: 'ca-central-1', name: 'Canada (Central)' },
  { code: 'ca-west-1', name: 'Canada West (Calgary)' },
  { code: 'eu-central-1', name: 'Europe (Frankfurt)' },
  { code: 'eu-central-2', name: 'Europe (Zurich)' },
  { code: 'eu-west-1', name: 'Europe (Ireland)' },
  { code: 'eu-west-2', name: 'Europe (London)' },
  { code: 'eu-west-3', name: 'Europe (Paris)' },
  { code: 'eu-south-1', name: 'Europe (Milan)' },
  { code: 'eu-south-2', name: 'Europe (Spain)' },
  { code: 'eu-north-1', name: 'Europe (Stockholm)' },
  { code: 'il-central-1', name: 'Israel (Tel Aviv)' },
  { code: 'me-south-1', name: 'Middle East (Bahrain)' },
  { code: 'me-central-1', name: 'Middle East (UAE)' },
  { code: 'mx-central-1', name: 'Mexico (Central)' },
  { code: 'sa-east-1', name: 'South America (São Paulo)' },
  { code: 'us-gov-east-1', name: 'AWS GovCloud (US-East)' },
  { code: 'us-gov-west-1', name: 'AWS GovCloud (US-West)' },
  { code: 'cn-north-1', name: 'China (Beijing)' },
  { code: 'cn-northwest-1', name: 'China (Ningxia)' },
];

/** Region code syntax (also accepts regions newer than AWS_REGIONS). */
export const AWS_REGION_RE = /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d{1,2}$/;
export const AWS_ACCOUNT_ID_RE = /^\d{12}$/;

export function awsRegionName(code: string): string {
  return AWS_REGIONS.find((r) => r.code === code)?.name ?? code;
}

export type AwsPartition = 'aws' | 'aws-cn' | 'aws-us-gov';

export function awsPartition(region: string): AwsPartition {
  if (region.startsWith('cn-')) return 'aws-cn';
  if (region.startsWith('us-gov-')) return 'aws-us-gov';
  return 'aws';
}

/** DNS suffix of the regional service endpoints. */
export function awsDnsSuffix(region: string): string {
  return region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com';
}

/** A deep link into the AWS console, e.g. awsConsoleUrl('eu-west-1', 'cloudwatch/home?region=eu-west-1#alarmsV2:'). */
export function awsConsoleUrl(region: string, path: string): string {
  const partition = awsPartition(region);
  const host =
    partition === 'aws-cn' ? `${region}.console.amazonaws.cn` : partition === 'aws-us-gov' ? 'console.amazonaws-us-gov.com' : `${region}.console.aws.amazon.com`;
  return `https://${host}/${path.replace(/^\/+/, '')}`;
}

export function awsAlarmConsoleUrl(region: string, alarmName: string): string {
  return awsConsoleUrl(region, `cloudwatch/home?region=${region}#alarmsV2:alarm/${encodeURIComponent(alarmName)}`);
}

export function awsCloudTrailConsoleUrl(region: string, eventId: string): string {
  return awsConsoleUrl(region, `cloudtrailv2/home?region=${region}#/events/${encodeURIComponent(eventId)}`);
}

/** Region and account of an ARN ("arn:partition:service:region:account:resource"). */
export function parseArn(arn: string): { partition: string; service: string; region: string; account: string; resource: string } | null {
  const parts = arn.split(':');
  if (parts.length < 6 || parts[0] !== 'arn') return null;
  return { partition: parts[1]!, service: parts[2]!, region: parts[3]!, account: parts[4]!, resource: parts.slice(5).join(':') };
}

// ---------------------------------------------------------------- CloudWatch namespaces

export interface AwsNamespaceInfo {
  namespace: string;
  label: string;
  /** The dimension that identifies one resource (EC2 InstanceId, Lambda FunctionName…). */
  resourceDimension: string | null;
  /** A representative metric for the overview chart (CloudWatch name and Opsvorn space aggregator). */
  sample: { metric: string; aggregator: 'avg' | 'sum' | 'max' | 'min'; title: string };
  /** Typical metrics per resource, used by the cost estimate. */
  metricsPerResource: number;
}

export const AWS_NAMESPACES: AwsNamespaceInfo[] = [
  { namespace: 'AWS/EC2', label: 'EC2', resourceDimension: 'InstanceId', sample: { metric: 'CPUUtilization', aggregator: 'avg', title: 'CPU utilization' }, metricsPerResource: 15 },
  { namespace: 'AWS/EBS', label: 'EBS', resourceDimension: 'VolumeId', sample: { metric: 'VolumeQueueLength', aggregator: 'avg', title: 'Queue length' }, metricsPerResource: 10 },
  { namespace: 'AWS/ApplicationELB', label: 'Application Load Balancer', resourceDimension: 'LoadBalancer', sample: { metric: 'RequestCount', aggregator: 'sum', title: 'Requests' }, metricsPerResource: 20 },
  { namespace: 'AWS/NetworkELB', label: 'Network Load Balancer', resourceDimension: 'LoadBalancer', sample: { metric: 'ActiveFlowCount', aggregator: 'sum', title: 'Active flows' }, metricsPerResource: 15 },
  { namespace: 'AWS/ELB', label: 'Classic Load Balancer', resourceDimension: 'LoadBalancerName', sample: { metric: 'RequestCount', aggregator: 'sum', title: 'Requests' }, metricsPerResource: 12 },
  { namespace: 'AWS/RDS', label: 'RDS', resourceDimension: 'DBInstanceIdentifier', sample: { metric: 'CPUUtilization', aggregator: 'avg', title: 'CPU utilization' }, metricsPerResource: 25 },
  { namespace: 'AWS/Lambda', label: 'Lambda', resourceDimension: 'FunctionName', sample: { metric: 'Invocations', aggregator: 'sum', title: 'Invocations' }, metricsPerResource: 10 },
  { namespace: 'AWS/SQS', label: 'SQS', resourceDimension: 'QueueName', sample: { metric: 'ApproximateNumberOfMessagesVisible', aggregator: 'max', title: 'Visible messages' }, metricsPerResource: 8 },
  { namespace: 'AWS/SNS', label: 'SNS', resourceDimension: 'TopicName', sample: { metric: 'NumberOfMessagesPublished', aggregator: 'sum', title: 'Messages published' }, metricsPerResource: 6 },
  { namespace: 'AWS/DynamoDB', label: 'DynamoDB', resourceDimension: 'TableName', sample: { metric: 'ConsumedReadCapacityUnits', aggregator: 'sum', title: 'Consumed read capacity' }, metricsPerResource: 12 },
  { namespace: 'AWS/ECS', label: 'ECS', resourceDimension: 'ServiceName', sample: { metric: 'CPUUtilization', aggregator: 'avg', title: 'CPU utilization' }, metricsPerResource: 4 },
  { namespace: 'ECS/ContainerInsights', label: 'ECS Container Insights', resourceDimension: 'ServiceName', sample: { metric: 'CpuUtilized', aggregator: 'avg', title: 'CPU used' }, metricsPerResource: 20 },
  { namespace: 'AWS/ElastiCache', label: 'ElastiCache', resourceDimension: 'CacheClusterId', sample: { metric: 'CPUUtilization', aggregator: 'avg', title: 'CPU utilization' }, metricsPerResource: 20 },
  { namespace: 'AWS/S3', label: 'S3', resourceDimension: 'BucketName', sample: { metric: 'BucketSizeBytes', aggregator: 'max', title: 'Bucket size' }, metricsPerResource: 2 },
  { namespace: 'AWS/ApiGateway', label: 'API Gateway', resourceDimension: 'ApiName', sample: { metric: 'Count', aggregator: 'sum', title: 'Requests' }, metricsPerResource: 6 },
  { namespace: 'AWS/CloudFront', label: 'CloudFront', resourceDimension: 'DistributionId', sample: { metric: 'Requests', aggregator: 'sum', title: 'Requests' }, metricsPerResource: 6 },
  { namespace: 'AWS/Kinesis', label: 'Kinesis Data Streams', resourceDimension: 'StreamName', sample: { metric: 'IncomingRecords', aggregator: 'sum', title: 'Incoming records' }, metricsPerResource: 15 },
  { namespace: 'AWS/Firehose', label: 'Data Firehose', resourceDimension: 'DeliveryStreamName', sample: { metric: 'IncomingRecords', aggregator: 'sum', title: 'Incoming records' }, metricsPerResource: 10 },
  { namespace: 'AWS/States', label: 'Step Functions', resourceDimension: 'StateMachineArn', sample: { metric: 'ExecutionsStarted', aggregator: 'sum', title: 'Executions started' }, metricsPerResource: 10 },
  { namespace: 'AWS/Events', label: 'EventBridge', resourceDimension: 'RuleName', sample: { metric: 'Invocations', aggregator: 'sum', title: 'Rule invocations' }, metricsPerResource: 5 },
  { namespace: 'AWS/Logs', label: 'CloudWatch Logs', resourceDimension: 'LogGroupName', sample: { metric: 'IncomingBytes', aggregator: 'sum', title: 'Incoming bytes' }, metricsPerResource: 4 },
  { namespace: 'AWS/NATGateway', label: 'NAT Gateway', resourceDimension: 'NatGatewayId', sample: { metric: 'BytesOutToDestination', aggregator: 'sum', title: 'Bytes out' }, metricsPerResource: 14 },
  { namespace: 'AWS/Route53', label: 'Route 53', resourceDimension: 'HealthCheckId', sample: { metric: 'HealthCheckStatus', aggregator: 'min', title: 'Health check status' }, metricsPerResource: 3 },
  { namespace: 'AWS/ES', label: 'OpenSearch Service', resourceDimension: 'DomainName', sample: { metric: 'CPUUtilization', aggregator: 'avg', title: 'CPU utilization' }, metricsPerResource: 30 },
  { namespace: 'AWS/AutoScaling', label: 'Auto Scaling', resourceDimension: 'AutoScalingGroupName', sample: { metric: 'GroupInServiceInstances', aggregator: 'sum', title: 'In-service instances' }, metricsPerResource: 8 },
  { namespace: 'AWS/EFS', label: 'EFS', resourceDimension: 'FileSystemId', sample: { metric: 'ClientConnections', aggregator: 'sum', title: 'Client connections' }, metricsPerResource: 10 },
  { namespace: 'AWS/Kafka', label: 'MSK', resourceDimension: 'Cluster Name', sample: { metric: 'BytesInPerSec', aggregator: 'avg', title: 'Bytes in per second' }, metricsPerResource: 20 },
  { namespace: 'AWS/Billing', label: 'Billing', resourceDimension: null, sample: { metric: 'EstimatedCharges', aggregator: 'max', title: 'Estimated charges' }, metricsPerResource: 1 },
];

export function awsNamespaceInfo(namespace: string): AwsNamespaceInfo | undefined {
  return AWS_NAMESPACES.find((n) => n.namespace === namespace);
}

// ---------------------------------------------------------------- metric naming (Datadog-compatible)

const PREFIX_OVERRIDES: Record<string, string> = {
  'ECS/ContainerInsights': 'aws.ecs.containerinsights',
  ContainerInsights: 'aws.containerinsights',
};

/**
 * The Opsvorn metric prefix of a CloudWatch namespace, matching the Datadog AWS integration:
 * AWS/ApplicationELB → aws.applicationelb. Custom namespaces are lowercased with "/" as the
 * separator (MyApp/Orders → myapp.orders).
 */
export function awsMetricPrefix(namespace: string): string {
  const override = PREFIX_OVERRIDES[namespace];
  if (override) return override;
  if (namespace.startsWith('AWS/')) return `aws.${namespace.slice(4).toLowerCase().replace(/[^a-z0-9]/g, '') || 'unknown'}`;
  const prefix = namespace
    .split('/')
    .map((p) => p.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, ''))
    .filter(Boolean)
    .join('.');
  if (!prefix) return 'cloudwatch';
  return /^[a-z]/.test(prefix) ? prefix : `cloudwatch.${prefix}`;
}

/**
 * The metric name part, matching Datadog: CPUUtilization → cpuutilization, NetworkIn → network_in,
 * HTTPCode_Target_2XX_Count → httpcode_target_2xx, HTTPCode_ELB_502_Count → httpcode_elb_5_0_2.
 */
export function awsMetricBaseName(metricName: string): string {
  const code = /^(HTTPCode_[A-Za-z]+_)(\d)(\d)(\d)_Count$/.exec(metricName);
  if (code) return `${code[1]!.toLowerCase()}${code[2]}_${code[3]}_${code[4]}`;
  const name = /^HTTPCode_.+_Count$/.test(metricName) ? metricName.slice(0, -'_Count'.length) : metricName;
  return (
    name
      .replace(/([a-z])([A-Z])/g, '$1_$2')
      .replace(/([a-z])([0-9])/g, '$1_$2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'value'
  );
}

export function awsMetricName(namespace: string, metricName: string): string {
  return `${awsMetricPrefix(namespace)}.${awsMetricBaseName(metricName)}`;
}

/**
 * Suffix of an extra statistic's gauge, as Datadog names them: p99 → p99, p99.9 → p99.9
 * (aws.lambda.duration.p99.9), TM99 → tm99, TM(25%:75%) → tm_25_75.
 */
export function awsStatSuffix(stat: string): string {
  const s = stat.trim().toLowerCase();
  if (/^[a-z]+\d+(?:\.\d+)?$/.test(s)) return s;
  return s.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'stat';
}

/** The statistic suffix awsStatSuffix appends to a gauge name: .p99, .p99.9, .tm_25_75, .iqm. */
export const AWS_STAT_GAUGE_SUFFIX = /\.(?:(?:p|tm|wm|tc|ts|pr)(?:\d+(?:\.\d+)?|(?:_\d+)+)|iqm)$/;

/** Tag key of a CloudWatch dimension: InstanceId → instanceid, "Cluster Name" → cluster_name. */
export function awsDimensionTag(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '_');
}

/** Lambda enhanced metrics computed from REPORT lines (names as in the Datadog Lambda extension). */
export const AWS_LAMBDA_ENHANCED = {
  invocations: 'aws.lambda.enhanced.invocations',
  errors: 'aws.lambda.enhanced.errors',
  timeouts: 'aws.lambda.enhanced.timeouts',
  outOfMemory: 'aws.lambda.enhanced.out_of_memory',
  duration: 'aws.lambda.enhanced.duration',
  billedDuration: 'aws.lambda.enhanced.billed_duration',
  initDuration: 'aws.lambda.enhanced.init_duration',
  maxMemoryUsed: 'aws.lambda.enhanced.max_memory_used',
  memorySize: 'aws.lambda.enhanced.memory_size',
  coldStarts: 'aws.lambda.enhanced.cold_starts',
  estimatedCost: 'aws.lambda.enhanced.estimated_cost',
} as const;

// ---------------------------------------------------------------- pricing (us-east-1, USD)

export const AWS_PRICING = {
  /** CloudWatch Metric Streams, per 1,000 metric updates (one metric, one minute; each extra statistic is one more update). */
  metricStreamPer1kUpdates: 0.003,
  /** CloudWatch GetMetricData, per 1,000 metrics requested (each statistic is one metric). */
  getMetricDataPer1kMetrics: 0.01,
  /** Data Firehose direct ingestion, per GB. */
  firehosePerGb: 0.029,
  /** CloudWatch Logs standard ingestion, per GB (already billed when the logs are in CloudWatch). */
  logsIngestPerGb: 0.5,
  lambdaPerGbSecondX86: 0.0000166667,
  lambdaPerGbSecondArm: 0.0000133334,
  lambdaPerMillionRequests: 0.2,
} as const;

export const MINUTES_PER_MONTH = 43_200;
/** Approximate Firehose bytes per streamed metric update. */
const STREAM_BYTES_PER_UPDATE = { 'opentelemetry1.0': 350, json: 600 } as const;
/** Statistics requested per metric by the poller (SampleCount, Sum, Minimum, Maximum). */
export const AWS_POLL_STATISTICS = 4;

export type AwsMetricStreamFormat = 'opentelemetry1.0' | 'json';

export interface AwsCostInput {
  /** Distinct CloudWatch metrics (namespace + name + dimensions). */
  metrics: number;
  /** How metrics reach Opsvorn; "none" when only logs are forwarded. */
  collection: 'stream' | 'poll' | 'none';
  streamFormat?: AwsMetricStreamFormat;
  /** Extra statistics (percentiles) streamed per minute, summed over all metrics. */
  extraStatistics?: number;
  /** Polling period in seconds (default 300). */
  periodSeconds?: number;
  /** Logs forwarded through Data Firehose, GB per month. */
  logsGbPerMonth?: number;
}

export interface AwsCostLine {
  label: string;
  detail: string;
  usd: number;
}

export interface AwsCostEstimate {
  lines: AwsCostLine[];
  totalUsd: number;
}

const usd = (n: number) => Math.round(n * 100) / 100;
const fmtInt = (n: number) => Math.round(n).toLocaleString('en-US');

/** Monthly AWS charges caused by sending telemetry to Opsvorn (list prices, us-east-1). */
export function estimateAwsCost(input: AwsCostInput): AwsCostEstimate {
  const metrics = Math.max(0, Math.round(input.metrics));
  const lines: AwsCostLine[] = [];
  if (input.collection === 'stream') {
    const updates = metrics * MINUTES_PER_MONTH;
    lines.push({
      label: 'CloudWatch Metric Streams',
      detail: `${fmtInt(updates)} metric updates × $${AWS_PRICING.metricStreamPer1kUpdates} per 1,000`,
      usd: usd((updates / 1000) * AWS_PRICING.metricStreamPer1kUpdates),
    });
    const extra = Math.max(0, Math.round(input.extraStatistics ?? 0)) * MINUTES_PER_MONTH;
    if (extra > 0) {
      lines.push({
        label: 'Extra statistics (percentiles)',
        detail: `${fmtInt(extra)} updates × $${AWS_PRICING.metricStreamPer1kUpdates} per 1,000`,
        usd: usd((extra / 1000) * AWS_PRICING.metricStreamPer1kUpdates),
      });
    }
    const gb = ((updates + extra) * STREAM_BYTES_PER_UPDATE[input.streamFormat ?? 'opentelemetry1.0']) / 1e9;
    lines.push({ label: 'Data Firehose (metrics)', detail: `≈ ${gb.toFixed(1)} GB × $${AWS_PRICING.firehosePerGb} per GB`, usd: usd(gb * AWS_PRICING.firehosePerGb) });
  } else if (input.collection === 'poll') {
    const period = Math.max(60, input.periodSeconds ?? 300);
    const requested = metrics * AWS_POLL_STATISTICS * ((MINUTES_PER_MONTH * 60) / period);
    lines.push({
      label: 'CloudWatch GetMetricData',
      detail: `${fmtInt(requested)} metrics requested (${AWS_POLL_STATISTICS} statistics every ${period / 60} min) × $${AWS_PRICING.getMetricDataPer1kMetrics} per 1,000`,
      usd: usd((requested / 1000) * AWS_PRICING.getMetricDataPer1kMetrics),
    });
  }
  const logsGb = Math.max(0, input.logsGbPerMonth ?? 0);
  if (logsGb > 0) {
    lines.push({ label: 'Data Firehose (logs)', detail: `${logsGb.toLocaleString('en-US')} GB × $${AWS_PRICING.firehosePerGb} per GB`, usd: usd(logsGb * AWS_PRICING.firehosePerGb) });
  }
  return { lines, totalUsd: usd(lines.reduce((s, l) => s + l.usd, 0)) };
}

/** Cost of one Lambda invocation (Datadog's aws.lambda.enhanced.estimated_cost). */
export function lambdaInvocationCost(billedDurationMs: number, memoryMb: number, arch: 'x86_64' | 'arm64' = 'x86_64'): number {
  const rate = arch === 'arm64' ? AWS_PRICING.lambdaPerGbSecondArm : AWS_PRICING.lambdaPerGbSecondX86;
  return (billedDurationMs / 1000) * (memoryMb / 1024) * rate + AWS_PRICING.lambdaPerMillionRequests / 1e6;
}

// ---------------------------------------------------------------- setup snippets

export interface AwsSetupOptions {
  /** Opsvorn's public base URL (https, no trailing slash). */
  opsvornUrl: string;
  /** Ingest key (vgi_…) used by Data Firehose and EventBridge. */
  ingestKey: string;
  regions: string[];
  stackName: string;
  /** Read-only role Opsvorn assumes to poll CloudWatch, EC2 and tags. */
  pollingRole: boolean;
  principalArn: string;
  externalId: string;
  metricStream: boolean;
  metricStreamFormat: AwsMetricStreamFormat;
  namespaceFilter: 'all' | 'include' | 'exclude';
  namespaces: string[];
  /** Stream p50/p90/p95/p99 for latency metrics (Lambda, ALB, API Gateway). */
  percentiles: boolean;
  logs: boolean;
  /** Log groups to subscribe (at most 10). */
  logGroups: string[];
  /** Account-level subscription of every log group (overrides logGroups). */
  allLogGroups: boolean;
  logFilterPattern: string;
  alarms: boolean;
  /** CloudWatch integration URL of an Opsvorn service (…/integrations/<token>/cloudwatch). */
  alarmWebhookUrl: string;
  events: boolean;
  cloudTrailWrites: boolean;
}

export const AWS_MAX_STACK_NAMESPACES = 20;
export const AWS_MAX_STACK_LOG_GROUPS = 10;
/** Valid as a CloudFormation stack name, a Terraform `name` and a resource-name prefix. */
export const AWS_STACK_NAME_RE = /^[A-Za-z][A-Za-z0-9-]{0,23}$/;

/** Sources and detail types the default EventBridge rule forwards as change events. */
export const AWS_CHANGE_EVENT_SOURCES = ['aws.ecs', 'aws.codedeploy', 'aws.codepipeline', 'aws.health', 'aws.cloudwatch', 'aws.autoscaling', 'aws.ec2', 'aws.elasticbeanstalk', 'aws.amplify', 'aws.rds'] as const;
export const AWS_CHANGE_EVENT_DETAIL_TYPES = [
  'ECS Deployment State Change',
  'CodeDeploy Deployment State-change Notification',
  'CodePipeline Pipeline Execution State Change',
  'AWS Health Event',
  'CloudWatch Alarm State Change',
  'EC2 Instance Launch Successful',
  'EC2 Instance Launch Unsuccessful',
  'EC2 Instance Terminate Successful',
  'EC2 Instance Terminate Unsuccessful',
  'EC2 Instance State-change Notification',
  'EC2 Spot Instance Interruption Warning',
  'Elastic Beanstalk resource status change',
  'Amplify Deployment Status Change',
  'RDS DB Instance Event',
  'RDS DB Cluster Event',
] as const;

/** Frequent CloudTrail write calls that are plumbing rather than changes (filtered by the rule and again on intake). */
export const AWS_CLOUDTRAIL_NOISY_WRITES = [
  'AssumeRole',
  'AssumeRoleWithSAML',
  'AssumeRoleWithWebIdentity',
  'ConsoleLogin',
  'CreateGrant',
  'CreateLogStream',
  'CreateNetworkInterface',
  'DeleteNetworkInterface',
  'GetFederationToken',
  'PutComplianceItems',
  'PutEvaluations',
  'PutEvents',
  'PutInventory',
  'PutLogEvents',
  'PutMetricData',
  'PutRecord',
  'PutRecordBatch',
  'PutRecords',
  'PutTelemetryRecords',
  'PutTraceSegments',
  'RetireGrant',
  'SendMessage',
  'SendSSHPublicKey',
  'StartQuery',
  'StartSession',
  'StopQuery',
  'UpdateInstanceAssociationStatus',
  'UpdateInstanceInformation',
] as const;

const bool = (b: boolean) => (b ? 'true' : 'false');

/** CloudFormation parameters for one region (the polling role is only created in the first region). */
export function awsStackParameters(o: AwsSetupOptions, region: string): Array<[string, string]> {
  const primary = region === (o.regions[0] ?? region);
  const params: Array<[string, string]> = [
    ['OpsvornUrl', o.opsvornUrl.replace(/\/+$/, '')],
    ['IngestKey', o.ingestKey],
    ['CreatePollingRole', bool(o.pollingRole && primary)],
  ];
  if (o.pollingRole && primary) params.push(['OpsvornPrincipalArn', o.principalArn], ['ExternalId', o.externalId]);
  params.push(['EnableMetricStream', bool(o.metricStream)]);
  if (o.metricStream) {
    params.push(['MetricStreamFormat', o.metricStreamFormat], ['MetricNamespaceFilter', o.namespaceFilter]);
    if (o.namespaceFilter !== 'all') params.push(['MetricNamespaces', o.namespaces.slice(0, AWS_MAX_STACK_NAMESPACES).join(',')]);
    params.push(['StreamPercentiles', bool(o.percentiles)]);
  }
  params.push(['EnableLogs', bool(o.logs)]);
  if (o.logs) {
    params.push(['SubscribeAllLogGroups', bool(o.allLogGroups)]);
    if (!o.allLogGroups) params.push(['LogGroupNames', o.logGroups.slice(0, AWS_MAX_STACK_LOG_GROUPS).join(',')]);
    if (o.logFilterPattern) params.push(['LogFilterPattern', o.logFilterPattern]);
  }
  params.push(['EnableAlarms', bool(o.alarms)]);
  if (o.alarms) params.push(['AlarmWebhookUrl', o.alarmWebhookUrl]);
  params.push(['EnableEvents', bool(o.events)]);
  if (o.events) params.push(['ForwardCloudTrailWrites', bool(o.cloudTrailWrites)]);
  return params;
}

/** Shell-quotes a value for POSIX shells. */
export function shellQuote(v: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

/** `aws cloudformation deploy` commands, one per region. */
export function awsCloudFormationCommands(o: AwsSetupOptions, templateFile = 'opsvorn-aws.yaml'): string {
  const regions = o.regions.length ? o.regions : ['us-east-1'];
  return regions
    .map((region) => {
      const params = awsStackParameters(o, region).map(([k, v]) => `    ${shellQuote(`${k}=${v}`)}`);
      return [
        `aws cloudformation deploy \\`,
        `  --region ${region} \\`,
        `  --stack-name ${shellQuote(o.stackName)} \\`,
        `  --template-file ${templateFile} \\`,
        `  --capabilities CAPABILITY_IAM \\`,
        `  --parameter-overrides \\`,
        params.join(' \\\n'),
      ].join('\n');
    })
    .join('\n\n');
}

// HCL strings are JSON strings in which ${ and %{ start template sequences.
const tfString = (v: string) => JSON.stringify(v).replace(/([$%])\{/g, '$1$1{');
const tfList = (v: string[]) => `[${v.map(tfString).join(', ')}]`;

type HclAttr = [string, string];

/** Attribute lines aligned the way `terraform fmt` aligns them; groups are separated by blank lines. */
function hclAttrs(groups: HclAttr[][]): string[] {
  const out: string[] = [];
  for (const group of groups) {
    if (!group.length) continue;
    if (out.length) out.push('');
    const width = Math.max(...group.map(([k]) => k.length));
    for (const [k, v] of group) out.push(`  ${k.padEnd(width)} = ${v}`);
  }
  return out;
}

/** A Terraform configuration using the module in deploy/aws/terraform (one module block per region). */
export function awsTerraformConfig(o: AwsSetupOptions, source = './opsvorn-aws'): string {
  const regions = o.regions.length ? o.regions : ['us-east-1'];
  const out: string[] = [];
  for (const region of regions) {
    const alias = region.replace(/-/g, '_');
    const polling = o.pollingRole && region === regions[0];
    const role: HclAttr[] = [['create_polling_role', String(polling)]];
    if (polling) role.push(['opsvorn_principal_arn', tfString(o.principalArn)], ['external_id', tfString(o.externalId)]);
    const metrics: HclAttr[] = [['enable_metric_stream', String(o.metricStream)]];
    if (o.metricStream) {
      metrics.push(['metric_stream_format', tfString(o.metricStreamFormat)]);
      if (o.namespaceFilter !== 'all') metrics.push([`${o.namespaceFilter}_namespaces`, tfList(o.namespaces)]);
      metrics.push(['stream_percentiles', String(o.percentiles)]);
    }
    const logs: HclAttr[] = [['enable_logs', String(o.logs)]];
    if (o.logs) {
      logs.push(o.allLogGroups ? ['subscribe_all_log_groups', 'true'] : ['log_group_names', tfList(o.logGroups)]);
      if (o.logFilterPattern) logs.push(['log_filter_pattern', tfString(o.logFilterPattern)]);
    }
    const alarms: HclAttr[] = [['enable_alarms', String(o.alarms)]];
    if (o.alarms) alarms.push(['alarm_webhook_url', 'var.opsvorn_alarm_webhook_url']);
    const events: HclAttr[] = [['enable_events', String(o.events)]];
    if (o.events) events.push(['forward_cloudtrail_writes', String(o.cloudTrailWrites)]);
    const body = hclAttrs([
      [
        ['source', tfString(source)],
        ['providers', `{ aws = aws.${alias} }`],
      ],
      [
        ['name', tfString(o.stackName)],
        ['opsvorn_url', tfString(o.opsvornUrl.replace(/\/+$/, ''))],
        ['ingest_key', 'var.opsvorn_ingest_key'],
      ],
      role,
      metrics,
      logs,
      alarms,
      events,
    ]);
    out.push(`provider "aws" {\n  alias  = ${tfString(alias)}\n  region = ${tfString(region)}\n}\n`);
    out.push([`module "opsvorn_${alias}" {`, ...body, '}\n'].join('\n'));
  }
  out.push('variable "opsvorn_ingest_key" {\n  type      = string\n  sensitive = true\n}\n');
  if (o.alarms) out.push('variable "opsvorn_alarm_webhook_url" {\n  type      = string\n  sensitive = true\n}\n');
  return out.join('\n');
}

/** Environment for deploy/aws/opsvorn-aws-setup.sh (the AWS CLI alternative to CloudFormation), one run per region. */
export function awsCliCommands(o: AwsSetupOptions, script = 'opsvorn-aws-setup.sh'): string {
  const regions = o.regions.length ? o.regions : ['us-east-1'];
  return regions
    .map((region) => {
      const env: Array<[string, string]> = [
        ['AWS_REGION', region],
        ['OPSVORN_URL', o.opsvornUrl.replace(/\/+$/, '')],
        ['OPSVORN_INGEST_KEY', o.ingestKey],
        ['OPSVORN_PREFIX', o.stackName],
      ];
      if (o.pollingRole && region === regions[0]) env.push(['OPSVORN_PRINCIPAL_ARN', o.principalArn], ['OPSVORN_EXTERNAL_ID', o.externalId]);
      env.push(['OPSVORN_METRIC_STREAM', bool(o.metricStream)]);
      if (o.metricStream) {
        env.push(['OPSVORN_METRIC_FORMAT', o.metricStreamFormat]);
        if (o.namespaceFilter !== 'all') env.push([o.namespaceFilter === 'include' ? 'OPSVORN_INCLUDE_NAMESPACES' : 'OPSVORN_EXCLUDE_NAMESPACES', o.namespaces.join(',')]);
        env.push(['OPSVORN_PERCENTILES', bool(o.percentiles)]);
      }
      env.push(['OPSVORN_ALL_LOG_GROUPS', bool(o.logs && o.allLogGroups)]);
      env.push(['OPSVORN_LOG_GROUPS', o.logs && !o.allLogGroups ? o.logGroups.join(',') : '']);
      if (o.logs && o.logFilterPattern) env.push(['OPSVORN_LOG_FILTER_PATTERN', o.logFilterPattern]);
      env.push(['OPSVORN_ALARM_WEBHOOK_URL', o.alarms ? o.alarmWebhookUrl : '']);
      env.push(['OPSVORN_EVENTS', bool(o.events)]);
      if (o.events) env.push(['OPSVORN_CLOUDTRAIL_WRITES', bool(o.cloudTrailWrites)]);
      return `${env.map(([k, v]) => `${k}=${shellQuote(v)}`).join(' \\\n')} \\\n  bash ${script}`;
    })
    .join('\n\n');
}

// ---------------------------------------------------------------- API types

/** GET /api/v1/aws/setup */
export interface AwsSetupInfo {
  baseUrl: string;
  /** Data Firehose HTTP endpoint (metric streams and CloudWatch Logs). */
  firehoseUrl: string;
  /** EventBridge API destination. */
  eventsUrl: string;
  /** The AWS principal Opsvorn's poller runs as (OPSVORN_AWS_PRINCIPAL_ARN), trusted by the polling role. */
  principalArn: string | null;
  /** The external id all roles of this workspace use; null when each account has its own. */
  externalId: string | null;
  files: Array<{ name: string; title: string; url: string; available: boolean }>;
}

/** GET /api/v1/aws/accounts/:id/role-setup */
export interface AwsRoleSetup {
  externalId: string;
  principalArn: string | null;
  trustPolicy: string;
  permissionsPolicy: string;
}

export interface AwsSignalActivity {
  count: number;
  lastAt: string | null;
}

/** Data pushed by one AWS account (Firehose, EventBridge, SNS), as seen by this server process. */
export interface AwsAccountActivity {
  awsAccountId: string;
  metrics: AwsSignalActivity;
  logs: AwsSignalActivity;
  events: AwsSignalActivity;
  alarms: AwsSignalActivity;
  regions: string[];
  namespaces: string[];
  lastError: string | null;
}

/** GET /api/v1/aws/activity */
export interface AwsActivityResponse {
  accounts: AwsAccountActivity[];
  firehose: { lastRequestAt: string | null; requests: number; lastError: string | null };
  /** SNS subscriptions confirmed (or not) by the CloudWatch alarm endpoint, newest first. */
  snsSubscriptions: AwsSnsSubscription[];
  /** What the last polls of each AWS cloud account found. */
  polls: AwsPollSummary[];
}

export interface AwsSnsSubscription {
  topicArn: string;
  subscriptionArn: string | null;
  status: 'confirmed' | 'failed' | 'unsubscribed';
  at: string;
  error: string | null;
  /** Integration key (of a service) the subscription posts to. */
  integrationKeyId: string | null;
  awsAccountId: string | null;
  region: string | null;
}

export interface AwsPollRegionSummary {
  region: string;
  /** CloudWatch metrics read with GetMetricData (each with SampleCount, Sum, Minimum and Maximum). */
  metrics: number;
  namespaces: Array<{ namespace: string; metrics: number }>;
  /** Namespaces left to a metric stream that delivers them. */
  streamed: string[];
  /** Metrics left out by the account's maxMetrics limit. */
  truncated: number;
  /** Running EC2 instances recorded as hosts (null when resources are not collected). */
  instances: number | null;
  /** Tagged resources loaded with GetResources (null when not loaded). */
  resources: number | null;
  /** End of the last period read, ISO. */
  readUntil: string | null;
  errors: string[];
}

/** The outcome of an AWS account's polls (stored per cloud account). */
export interface AwsPollSummary {
  cloudAccountId: string;
  awsAccountId: string | null;
  /** The identity the calls run as (GetCallerIdentity). */
  arn: string | null;
  at: string;
  periodSeconds: number;
  regions: AwsPollRegionSummary[];
  /** GetMetricData list price per month for the metrics polled now. */
  monthlyCostUsd: number;
}

export interface AwsNamespaceSummary {
  namespace: string;
  label: string;
  prefix: string;
  metrics: number;
  series: number;
  resources: number;
  lastSeenAt: string | null;
  /** Metric query for the overview chart. */
  sample: { query: string; title: string } | null;
}

/** GET /api/v1/aws/namespaces */
export interface AwsNamespacesResponse {
  from: number;
  to: number;
  namespaces: AwsNamespaceSummary[];
}

export interface AwsLambdaRow {
  functionName: string;
  region: string | null;
  awsAccount: string | null;
  invocations: number;
  errors: number;
  /** errors / invocations, 0..1. */
  errorRate: number | null;
  /** Null when only CloudWatch metrics (no REPORT lines) are available. */
  timeouts: number | null;
  coldStarts: number | null;
  avgDurationMs: number | null;
  /** Approximate: the p95 of each of about 12 intervals, weighted by invocations. */
  p95DurationMs: number | null;
  costUsd: number | null;
  memorySizeMb: number | null;
  /** "enhanced" (from REPORT log lines) or "cloudwatch" (AWS/Lambda metrics). */
  source: 'enhanced' | 'cloudwatch';
}

/** GET /api/v1/aws/lambda (from/to: the window actually summarized, aligned to whole steps). */
export interface AwsLambdaResponse {
  from: number;
  to: number;
  functions: AwsLambdaRow[];
  /** More functions than the 500 summarized. */
  truncated: boolean;
}

/** Account settings stored in cloud_accounts.config for provider "aws". */
export interface AwsAccountConfig {
  regions: string[];
  /** Call AWS APIs (CloudWatch, EC2, tags); false for accounts that only push data. */
  polling: boolean;
  /** Poll CloudWatch metrics for namespaces no metric stream covers. */
  pollMetrics: boolean;
  /** Record EC2 instances as hosts and load resource tags. */
  collectResources: boolean;
  /** Namespaces to poll; empty polls every namespace with metrics active in the last 3 hours. */
  namespaces: string[];
  excludeNamespaces: string[];
  /** Metric names to poll or skip per namespace ("*" globs), e.g. {"AWS/EC2":{"exclude":["*Credit*"]}}. */
  metricFilters: Record<string, { include?: string[]; exclude?: string[] }>;
  periodSeconds: 60 | 300;
  /** Most metrics polled per region (bounds the GetMetricData bill). */
  maxMetrics: number;
  /** "key:value" filters (a resource must match one per key); "*" globs in values. */
  tagFilters: string[];
  roleArn?: string;
  /** Overrides the external id Opsvorn derives for this account. */
  roleExternalId?: string;
  /** Profile in the shared credentials file of the Opsvorn server. */
  profile?: string;
  /** Endpoint for every AWS API call (VPC endpoints, LocalStack, tests). */
  endpointUrl?: string;
}

export const AWS_DEFAULT_POLL_NAMESPACES = ['AWS/EC2', 'AWS/EBS', 'AWS/ApplicationELB', 'AWS/RDS', 'AWS/Lambda', 'AWS/SQS', 'AWS/DynamoDB'];

/** The API calls the poller makes (the policy of the polling role). */
export const AWS_POLLING_ACTIONS = ['cloudwatch:GetMetricData', 'cloudwatch:ListMetrics', 'ec2:DescribeInstances', 'tag:GetResources'] as const;

/** IAM permissions policy of the polling role (JSON). */
export function awsPollingPolicy(): string {
  return JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'OpsvornReadOnly', Effect: 'Allow', Action: [...AWS_POLLING_ACTIONS], Resource: '*' }] }, null, 2);
}

/** Trust policy letting Opsvorn's principal assume the polling role with the external id (JSON). */
export function awsTrustPolicy(principalArn: string | null, externalId: string): string {
  return JSON.stringify(
    {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { AWS: principalArn || 'arn:aws:iam::<OPSVORN_ACCOUNT_ID>:role/<OPSVORN_ROLE>' },
          Action: 'sts:AssumeRole',
          Condition: { StringEquals: { 'sts:ExternalId': externalId } },
        },
      ],
    },
    null,
    2,
  );
}
