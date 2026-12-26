// What Dynatrace's built-in metrics and dimensions are called in Opsvorn.

import { AWS_NAMESPACES, awsDimensionTag, awsMetricBaseName, awsMetricPrefix } from '../../shared/aws';
import type { MeasureAgg } from '../../shared/query';
import { Untranslatable } from './promparse';
import { metricName } from './promql';

export interface Source {
  /** The metric; without one the number is counted from the spans of services. */
  metric?: string;
  /** Spans that count, and what is measured on them. */
  spans?: string;
  field?: string;
  agg?: MeasureAgg;
  /** Metric tags that are part of the meaning. */
  only?: string;
  /** Dynatrace's number is this many times ours. */
  scale?: number;
  /** Another metric to take off this one, or to divide it by. */
  minus?: string;
  over?: string;
  /** The number is how many of these spans there are in percent of `of`. */
  of?: string;
  /** Dynatrace has what is left of 100 percent. */
  rest?: boolean;
  unit?: string;
  /** What Dynatrace shows when no aggregation is given. */
  as: 'avg' | 'sum' | 'max' | 'min';
  /** It counts what happened, so that a chart shows how many in each bar. */
  counts?: boolean;
  /** The number only grows here, while Dynatrace's is how much it has grown. */
  rising?: boolean;
  /** No other aggregation makes sense, because Opsvorn has one series for each pod or container. */
  always?: boolean;
  /** Dimensions a series is split by when nothing says otherwise. */
  splits: string[];
}

const HOST = ['dt.entity.host'];
const DISK = ['dt.entity.host', 'dt.entity.disk'];
const NIC = ['dt.entity.host', 'dt.entity.network_interface'];
const SERVICE = ['dt.entity.service'];
const POD = ['k8s.pod.name'];
const CONTAINER = ['k8s.container.name'];
const NODE = ['k8s.node.name'];
const CLAIM = ['k8s.persistent_volume_claim.name'];
/** Dynatrace shows thousandths of a core. */
const CORES = { scale: 1000 };

const gauge = (metric: string, splits: string[], unit?: string, more: Partial<Source> = {}): Source => ({ metric, as: 'avg', splits, ...(unit ? { unit } : {}), ...more });
/** A fraction from 0 to 1 that Dynatrace shows in percent. */
const share = (metric: string, splits: string[], more: Partial<Source> = {}): Source => gauge(metric, splits, 'fraction', { scale: 100, ...more });
/** One series for each pod or container: what counts is how many there are. */
const pods = (metric: string, splits: string[]): Source => ({ metric, agg: 'count', as: 'sum', always: true, splits });
const spans = (search: string, agg: MeasureAgg, more: Partial<Source> = {}): Source => ({ spans: search, agg, as: agg === 'count' ? 'sum' : 'avg', splits: SERVICE, ...more });

export const ENTRY = 'entry:true';
const time = (search: string): Source => spans(search, 'avg', { field: '@duration', scale: 1000, unit: 'millisecond' });
const count = (search: string): Source => spans(search, 'count');
const errorRate = (search: string): Source => spans(search, 'error_rate', { unit: 'percent' });

const cpu = (part: string): Source => gauge(`system.cpu.${part}`, HOST, 'percent');
const probe = (type: string, metric: string, more: Partial<Source> = {}): Source => ({ metric: `synthetics.check.${metric}`, only: `type:${type}`, as: 'avg', splits: ['dt.entity.synthetic_test'], ...more });
const up = (type: string): Source => probe(type, 'up', { scale: 100, unit: 'fraction' });
const took = (type: string): Source => probe(type, 'duration', { unit: 'millisecond' });

const count5xx: Source = { ...count(`${ENTRY} http.status_code:>=500`), of: ENTRY, unit: 'percent' };
const count4xx: Source = { ...count(`${ENTRY} http.status_code:[400 TO 499]`), of: ENTRY, unit: 'percent' };

const RESPONSE: Record<string, Source> = {
  'service.response.time': time(ENTRY),
  'service.response.server': time(ENTRY),
  'service.response.client': time(ENTRY),
  'service.requestCount.total': count(ENTRY),
  'service.requestCount.server': count(ENTRY),
  'service.requestCount.client': count(ENTRY),
  'service.errors.total.count': count(`${ENTRY} status:error`),
  'service.errors.server.count': count(`${ENTRY} status:error`),
  'service.errors.client.count': count(`${ENTRY} status:error`),
  'service.errors.fivexx.count': count(`${ENTRY} http.status_code:>=500`),
  'service.errors.fourxx.count': count(`${ENTRY} http.status_code:[400 TO 499]`),
  'service.errors.total.rate': errorRate(ENTRY),
  'service.errors.server.rate': errorRate(ENTRY),
  'service.errors.client.rate': errorRate(ENTRY),
  'service.errors.fivexx.rate': count5xx,
  'service.errors.fourxx.rate': count4xx,
  'service.errors.server.successCount': count(`${ENTRY} -status:error`),
  'service.errors.total.successCount': count(`${ENTRY} -status:error`),
  'service.successes.server.rate': { ...errorRate(ENTRY), rest: true },
  'service.keyRequest.response.time': time(ENTRY),
  'service.keyRequest.response.server': time(ENTRY),
  'service.keyRequest.response.client': time(ENTRY),
  'service.keyRequest.count.total': count(ENTRY),
  'service.keyRequest.count.server': count(ENTRY),
  'service.keyRequest.count.client': count(ENTRY),
  'service.keyRequest.errors.server.count': count(`${ENTRY} status:error`),
  'service.keyRequest.errors.client.count': count(`${ENTRY} status:error`),
  'service.keyRequest.errors.fivexx.count': count(`${ENTRY} http.status_code:>=500`),
  'service.keyRequest.errors.fourxx.count': count(`${ENTRY} http.status_code:[400 TO 499]`),
  'service.keyRequest.errors.server.rate': errorRate(ENTRY),
  'service.keyRequest.errors.client.rate': errorRate(ENTRY),
  'service.keyRequest.successes.server.rate': { ...errorRate(ENTRY), rest: true },
  'dt.service.request.count': count(ENTRY),
  'dt.service.request.failure_count': count(`${ENTRY} status:error`),
  'dt.service.request.response_time': time(ENTRY),
};

const NAMES: Record<string, Source> = {
  ...RESPONSE,

  'host.cpu.usage': { ...cpu('idle'), rest: true },
  'host.cpu.user': cpu('user'),
  'host.cpu.system': cpu('system'),
  'host.cpu.iowait': cpu('iowait'),
  'host.cpu.steal': cpu('stolen'),
  'host.cpu.idle': cpu('idle'),
  'host.cpu.load': gauge('system.load.1', HOST),
  'host.cpu.load5m': gauge('system.load.5', HOST),
  'host.cpu.load15m': gauge('system.load.15', HOST),
  'host.mem.usage': share('system.mem.pct_usable', HOST, { rest: true }),
  'host.mem.used': gauge('system.mem.used', HOST, 'byte'),
  'host.mem.total': gauge('system.mem.total', HOST, 'byte'),
  'host.mem.avail.bytes': gauge('system.mem.usable', HOST, 'byte'),
  'host.mem.avail.pct': share('system.mem.pct_usable', HOST),
  'host.mem.swap.used': gauge('system.swap.used', HOST, 'byte'),
  'host.mem.swap.avail': gauge('system.swap.free', HOST, 'byte'),
  'host.mem.swap.total': gauge('system.swap.total', HOST, 'byte'),
  'host.disk.usedPct': share('system.disk.in_use', DISK),
  'host.disk.free': share('system.disk.in_use', DISK, { rest: true }),
  'host.disk.used': gauge('system.disk.used', DISK, 'byte'),
  'host.disk.avail': gauge('system.disk.free', DISK, 'byte'),
  'host.disk.bytesRead': gauge('system.io.rkb_s', DISK, undefined, { scale: 1024 }),
  'host.disk.bytesWritten': gauge('system.io.wkb_s', DISK, undefined, { scale: 1024 }),
  'host.disk.throughput.read': gauge('system.io.rkb_s', DISK, undefined, { scale: 1024 }),
  'host.disk.throughput.write': gauge('system.io.wkb_s', DISK, undefined, { scale: 1024 }),
  'host.disk.readOps': gauge('system.io.r_s', DISK),
  'host.disk.writeOps': gauge('system.io.w_s', DISK),
  'host.disk.utilTime': gauge('system.io.util', DISK, 'percent'),
  'host.net.nic.bytesRx': gauge('system.net.bytes_rcvd', NIC, 'byte/second'),
  'host.net.nic.bytesTx': gauge('system.net.bytes_sent', NIC, 'byte/second'),
  'host.net.nic.trafficIn': gauge('system.net.bytes_rcvd', NIC, 'byte/second', { scale: 8 }),
  'host.net.nic.trafficOut': gauge('system.net.bytes_sent', NIC, 'byte/second', { scale: 8 }),
  'host.net.nic.packets.rx': gauge('system.net.packets_in.count', NIC, 'packet/second'),
  'host.net.nic.packets.tx': gauge('system.net.packets_out.count', NIC, 'packet/second'),
  'host.net.nic.packets.errors': gauge('system.net.errors', NIC),
  'host.uptime': gauge('system.uptime', HOST, 'second'),
  'host.availability': share('opsvorn.agent.running', HOST),

  'tech.generic.cpu.usage': gauge('process.cpu.utilization', ['dt.entity.process_group_instance'], 'fraction', { scale: 100 }),
  'tech.generic.mem.workingSetSize': gauge('process.memory.usage', ['dt.entity.process_group_instance'], 'byte'),
  'tech.jvm.memory.pool.used': gauge('jvm.memory.used', ['dt.entity.process_group_instance', 'poolname'], 'byte'),
  'tech.jvm.memory.pool.max': gauge('jvm.memory.limit', ['dt.entity.process_group_instance', 'poolname'], 'byte'),
  'tech.jvm.memory.pool.committed': gauge('jvm.memory.committed', ['dt.entity.process_group_instance', 'poolname'], 'byte'),
  'tech.jvm.memory.runtime.max': gauge('jvm.memory.limit', ['dt.entity.process_group_instance'], 'byte'),
  'tech.jvm.threads.count': gauge('jvm.thread.count', ['dt.entity.process_group_instance']),
  'dt.process.cpu.usage': gauge('process.cpu.utilization', ['dt.entity.process_group_instance'], 'fraction', { scale: 100 }),
  'dt.process.memory.working_set_size': gauge('process.memory.usage', ['dt.entity.process_group_instance'], 'byte'),
  'dt.runtime.jvm.gc.collection_time': gauge('jvm.gc.duration', ['dt.entity.process_group_instance'], 'second', { scale: 1000 }),

  'containers.cpu.usagePercent': gauge('container.cpu.utilization', ['Container'], 'fraction', { scale: 100 }),
  'containers.memory.usagePercent': share('container.memory.usage', ['Container'], { over: 'container.memory.usage.limit' }),
  'containers.memory.residentSetBytes': gauge('container.memory.usage', ['Container'], 'byte'),
  'containers.memory.limitBytes': gauge('container.memory.usage.limit', ['Container'], 'byte'),

  'kubernetes.pods': pods('k8s.pod.phase', []),
  'kubernetes.containers': pods('k8s.container.ready', []),
  'kubernetes.node.pods': pods('k8s.pod.phase', ['k8s.node.name']),
  'kubernetes.container.restarts': gauge('k8s.container.restarts', POD, undefined, { as: 'max', rising: true }),
  'kubernetes.container.cpu_usage': gauge('container.cpu.usage', CONTAINER, undefined, CORES),
  'kubernetes.container.memory_working_set': gauge('container.memory.working_set', CONTAINER, 'byte'),
  'kubernetes.container.requests_cpu': gauge('k8s.container.cpu_request', CONTAINER, undefined, { ...CORES, as: 'sum' }),
  'kubernetes.container.limits_cpu': gauge('k8s.container.cpu_limit', CONTAINER, undefined, { ...CORES, as: 'sum' }),
  'kubernetes.container.requests_memory': gauge('k8s.container.memory_request', CONTAINER, 'byte', { as: 'sum' }),
  'kubernetes.container.limits_memory': gauge('k8s.container.memory_limit', CONTAINER, 'byte', { as: 'sum' }),
  'kubernetes.node.cpu_usage': gauge('k8s.node.cpu.usage', NODE, undefined, CORES),
  'kubernetes.node.memory_working_set': gauge('k8s.node.memory.working_set', NODE, 'byte'),
  'kubernetes.node.pods_allocatable': gauge('k8s.node.allocatable_pods', NODE, undefined, { as: 'sum' }),
  'kubernetes.node.cpu_allocatable': gauge('k8s.node.allocatable_cpu', NODE, undefined, { ...CORES, as: 'sum' }),
  'kubernetes.node.memory_allocatable': gauge('k8s.node.allocatable_memory', NODE, 'byte', { as: 'sum' }),
  'kubernetes.node.conditions': gauge('k8s.node.condition', ['k8s.node.name', 'node_condition']),
  'kubernetes.workload.pods_desired': gauge('k8s.deployment.desired', ['k8s.workload.name'], undefined, { as: 'sum' }),
  'kubernetes.persistentvolumeclaim.capacity': gauge('k8s.volume.capacity', CLAIM, 'byte'),
  'kubernetes.persistentvolumeclaim.available': gauge('k8s.volume.available', CLAIM, 'byte'),
  'kubernetes.persistentvolumeclaim.used': gauge('k8s.volume.capacity', CLAIM, 'byte', { minus: 'k8s.volume.available' }),

  'synthetic.http.availability.location.total': up('http'),
  'synthetic.http.availability.location.totalWoMaintenanceWindow': up('http'),
  'synthetic.http.execution.status': probe('http', 'count', { as: 'sum', counts: true }),
  'synthetic.http.duration.geo': took('http'),
  'synthetic.http.requests.duration.geo': took('http'),
  'synthetic.browser.availability.location.total': up('browser'),
  'synthetic.browser.availability.location.totalWoMaintenanceWindow': up('browser'),
  'synthetic.browser.totalDuration': took('browser'),
  'synthetic.browser.totalDuration.geo': took('browser'),
  'dt.synthetic.http.availability': up('http'),
  'dt.synthetic.http.duration': took('http'),
  'dt.synthetic.browser.availability': up('browser'),
};

const SAME: Record<string, string> = {
  'dt.host.cpu.load5m': 'host.cpu.load5m',
  'dt.host.cpu.load15m': 'host.cpu.load15m',
  'dt.host.memory.usage': 'host.mem.usage',
  'dt.host.memory.used': 'host.mem.used',
  'dt.host.memory.total': 'host.mem.total',
  'dt.host.memory.avail.bytes': 'host.mem.avail.bytes',
  'dt.host.memory.avail.percent': 'host.mem.avail.pct',
  'dt.host.memory.swap.used': 'host.mem.swap.used',
  'dt.host.memory.swap.avail': 'host.mem.swap.avail',
  'dt.host.memory.swap.total': 'host.mem.swap.total',
  'dt.host.disk.used.percent': 'host.disk.usedPct',
  'dt.host.disk.bytes_read': 'host.disk.bytesRead',
  'dt.host.disk.bytes_written': 'host.disk.bytesWritten',
  'dt.host.disk.read_ops': 'host.disk.readOps',
  'dt.host.disk.write_ops': 'host.disk.writeOps',
  'dt.host.disk.util_time': 'host.disk.utilTime',
  'dt.host.net.nic.bytes_rx': 'host.net.nic.bytesRx',
  'dt.host.net.nic.bytes_tx': 'host.net.nic.bytesTx',
  'dt.host.net.nic.packets.rx': 'host.net.nic.packets.rx',
  'dt.host.net.nic.packets.tx': 'host.net.nic.packets.tx',
};

// The part of a workload that isn't there under its own name is the same number with other groups.
const PARTS = /^(?:dt\.)?kubernetes\.(node|workload|persistentvolumeclaim|container)\.(\w+)$/;

/** The names of Dynatrace's own metrics that have no counterpart, by what they begin with. */
const MISSING: Array<[RegExp, string]> = [
  [/^apps\.|^dt\.rum\./, 'it is about real users, which Opsvorn measures as events: build it from RUM instead'],
  [/^billing\.|^dt\.billing\./, "it is about Dynatrace's own usage"],
  [/^queue\./, 'Opsvorn measures queues under Data streams'],
  [/^service\.dbconnections|^service\.dbChildCallCount/, 'Opsvorn measures databases under Databases'],
];

const TAGS: Record<string, string> = {
  'aws.region': 'region',
  'aws.account.id': 'aws_account',
  'dt.entity.aws_lambda_function': 'functionname',
  'dt.entity.relational_database_service': 'dbinstanceidentifier',
  'dt.entity.ec2_instance': 'instanceid',
  'dt.entity.host': 'host',
  'host.name': 'host',
  host: 'host',
  'dt.host.name': 'host',
  'host.entity.name': 'host',
  'dt.smartscape.host': 'host',
  'dt.entity.kubernetes_node': 'host',
  'k8s.node.name': 'host',
  'dt.entity.service': 'service',
  'service.name': 'service',
  service: 'service',
  'dt.service.name': 'service',
  'service.entity.name': 'service',
  'dt.smartscape.service': 'service',
  'service.version': 'version',
  'deployment.environment': 'env',
  'deployment.environment.name': 'env',
  'dt.entity.disk': 'mount',
  'disk.name': 'mount',
  'dt.entity.network_interface': 'device',
  'k8s.cluster.name': 'k8s.cluster.name',
  'k8s.namespace.name': 'k8s.namespace.name',
  'k8s.deployment.name': 'k8s.deployment.name',
  'k8s.pod.name': 'k8s.pod.name',
  'k8s.container.name': 'k8s.container.name',
  'k8s.persistentvolumeclaim.name': 'k8s.persistentvolumeclaim.name',
  'dt.entity.kubernetes_cluster': 'k8s.cluster.name',
  'dt.kubernetes.cluster.name': 'k8s.cluster.name',
  'dt.entity.cloud_application_namespace': 'k8s.namespace.name',
  'dt.kubernetes.workload.namespace': 'k8s.namespace.name',
  'k8s.workload.name': 'k8s.deployment.name',
  'dt.entity.cloud_application': 'k8s.deployment.name',
  'dt.kubernetes.workload.name': 'k8s.deployment.name',
  'dt.entity.cloud_application_instance': 'k8s.pod.name',
  'dt.entity.container_group_instance': 'k8s.container.name',
  'dt.entity.container_group': 'k8s.container.name',
  Container: 'container.name',
  container: 'container.name',
  'k8s.persistent_volume_claim.name': 'k8s.persistentvolumeclaim.name',
  'dt.entity.http_check': 'monitor',
  'dt.entity.synthetic_test': 'monitor',
  'dt.entity.synthetic_location': 'location',
  'dt.entity.geolocation': 'location',
  'dt.entity.process_group_instance': 'process.executable.name',
  'dt.entity.process_group': 'process.executable.name',
  'dt.entity.service_method': 'resource',
  'endpoint.name': 'resource',
  pod_phase: 'pod_phase',
  node_condition: 'condition',
  gcname: 'jvm.gc.name',
  poolname: 'jvm.memory.pool.name',
};

/** Tags that are called the same everywhere, whoever sent the metric. */
const EVERYWHERE = new Set(['host', 'service', 'version', 'env']);

/** The field of a span for a dimension. */
export function spanField(dimension: string): string {
  const tag = TAGS[dimension] ?? TAGS[dimension.toLowerCase()];
  if (tag && (EVERYWHERE.has(tag) || tag === 'resource')) return tag;
  return `@${tag ?? cleanTag(dimension.replace(/^dt\.entity\./i, ''))}`;
}

/** What a tag can't have in its name. */
const cleanTag = (name: string) => name.trim().replace(/[\s,{}()"'!:*]+/g, '_');

/** The tag for a dimension of a metric. Metrics that Dynatrace only passed on keep their own names. */
export function dimensionTag(dimension: string, own: boolean, metric = ''): string {
  const tag = TAGS[dimension] ?? TAGS[dimension.toLowerCase()];
  if (tag && (own || EVERYWHERE.has(tag))) return tag;
  if (/^dt\.entity\.azure_/i.test(dimension)) return 'name';
  if (/^dt\.entity\./i.test(dimension)) return tag ?? cleanTag(dimension.slice(10).toLowerCase());
  if (metric.startsWith('aws.')) return tag ?? cleanTag(awsDimensionTag(dimension));
  return cleanTag(dimension);
}

/** Whether one of Opsvorn's own metrics has a tag for a dimension; what cloud services tell has every dimension. */
export const hasDimension = (dimension: string, metric: string) =>
  /^(?:aws|azure|gcp)\./.test(metric) || !!(TAGS[dimension] ?? TAGS[dimension.toLowerCase()]) || /^dt\.entity\.azure_/i.test(dimension);

const snake = (name: string) =>
  name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();

/** The metrics of cloud services that Dynatrace gave names of its own. */
const CLOUD: Record<string, [string, Source['as'], string[]?]> = {
  'aws.lambda.duration': ['aws.lambda.duration', 'avg', ['functionname']],
  'aws.lambda.invocations': ['aws.lambda.invocations', 'sum', ['functionname']],
  'aws.lambda.errors': ['aws.lambda.errors', 'sum', ['functionname']],
  'aws.lambda.throttlers': ['aws.lambda.throttles', 'sum', ['functionname']],
  'aws.alb.requests': ['aws.applicationelb.request_count', 'sum', ['loadbalancer']],
  'aws.alb.respTime': ['aws.applicationelb.target_response_time', 'avg', ['loadbalancer']],
  'aws.alb.connections.active': ['aws.applicationelb.active_connection_count', 'sum', ['loadbalancer']],
  'aws.alb.errors.alb.http4xx': ['aws.applicationelb.httpcode_elb_4xx', 'sum', ['loadbalancer']],
  'aws.alb.errors.alb.http5xx': ['aws.applicationelb.httpcode_elb_5xx', 'sum', ['loadbalancer']],
  'aws.alb.errors.target.http4xx': ['aws.applicationelb.httpcode_target_4xx', 'sum', ['loadbalancer']],
  'aws.alb.errors.target.http5xx': ['aws.applicationelb.httpcode_target_5xx', 'sum', ['loadbalancer']],
  'aws.elb.reqCompl': ['aws.elb.request_count', 'sum', ['loadbalancername']],
  'aws.elb.latency': ['aws.elb.latency', 'avg', ['loadbalancername']],
  'aws.elb.errors.elb.http4xx': ['aws.elb.httpcode_elb_4xx', 'sum', ['loadbalancername']],
  'aws.elb.errors.elb.http5xx': ['aws.elb.httpcode_elb_5xx', 'sum', ['loadbalancername']],
  'aws.nlb.tcp.reset.elb': ['aws.networkelb.tcp_elb_reset_count', 'sum', ['loadbalancer']],
  'aws.nlb.tcp.reset.client': ['aws.networkelb.tcp_client_reset_count', 'sum', ['loadbalancer']],
  'aws.nlb.tcp.reset.target': ['aws.networkelb.tcp_target_reset_count', 'sum', ['loadbalancer']],
  'aws.ec2.cpu.usage': ['aws.ec2.cpuutilization', 'avg', ['instanceid']],
  'aws.rds.cpu.usage': ['aws.rds.cpuutilization', 'avg', ['dbinstanceidentifier']],
  'aws.rds.free': ['aws.rds.free_storage_space', 'avg', ['dbinstanceidentifier']],
  'aws.rds.memory.freeable': ['aws.rds.freeable_memory', 'avg', ['dbinstanceidentifier']],
  'aws.rds.connections': ['aws.rds.database_connections', 'avg', ['dbinstanceidentifier']],
  'azure.sqlDatabase.cpuPercent': ['azure.sql_servers_databases.cpu_percent', 'avg'],
  'azure.sqlDatabase.dtu.consumptionPerc': ['azure.sql_servers_databases.dtu_consumption_percent', 'avg'],
  'azure.sqlDatabase.dtu.limit.count': ['azure.sql_servers_databases.dtu_limit', 'avg'],
  'azure.sqlDatabase.storage.percent': ['azure.sql_servers_databases.storage_percent', 'avg'],
  'azure.vms.cpuUsage': ['azure.compute_virtualmachines.percentage_cpu', 'avg'],
};

const DIMENSIONS = [
  ...new Set(['AccountId', 'Region', 'ApiName', 'AvailabilityZone', 'Broker', 'ClientId', 'ClusterName', 'DBClusterIdentifier', 'DomainName', 'EventSourceUUID', 'HostedZoneId', 'Method', 'Operation', 'RuleName', 'ServiceName', 'Stage', 'StreamName', 'TableName', 'TargetGroup', 'TopicName', 'VolumeId', ...AWS_NAMESPACES.flatMap((n) => (n.resourceDimension ? [n.resourceDimension] : []))]),
].sort((a, b) => b.length - a.length);

/** `AccountIdDBInstanceIdentifierRegion`: the dimensions of a CloudWatch metric, written together. */
function awsDimensions(text: string): string[] {
  const out: string[] = [];
  while (text) {
    const known = DIMENSIONS.find((d) => text.startsWith(d)) ?? /^[A-Z]+[a-z\d]*(?:[A-Z][a-z\d]+)*?(?:Name|Id|Identifier|Type)(?=[A-Z]|$)/.exec(text)?.[0] ?? text;
    out.push(known);
    text = text.slice(known.length);
  }
  return out.filter((d) => d !== 'AccountId').map((d) => awsDimensionTag(d));
}

const STATS: Record<string, Source['as']> = { Sum: 'sum', Average: 'avg', Maximum: 'max', Minimum: 'min' };

/** `cloud.aws.sqs.approximateAgeOfOldestMessageByQueueName`: the CloudWatch metric with its dimensions. */
function cloudSource(key: string): Source | null {
  const m = /^cloud\.(aws\.([\w-]+)\.(.+)|azure\..+)$/i.exec(key);
  if (!m) return null;
  const own = CLOUD[key.slice(6)];
  if (own) return { metric: own[0], as: own[1], splits: own[2] ?? ['name'], ...(own[1] === 'sum' ? { counts: true } : {}) };
  if (!m[2]) return null;
  const at = m[3]!.search(/By(?=[A-Z])/);
  const [, name, stat] = /^(.+?)(Sum|Average|Maximum|Minimum)?$/.exec(at < 0 ? m[3]! : m[3]!.slice(0, at))!;
  const service = m[2].toLowerCase().replace(/[^a-z\d]/g, '');
  const namespace = AWS_NAMESPACES.find((n) => n.namespace.slice(n.namespace.indexOf('/') + 1).toLowerCase().replace(/[^a-z\d]/g, '') === service)?.namespace ?? `AWS/${m[2]}`;
  const metric = name!.replace(/(^|\.)([a-z])/g, (_x, _dot, letter: string) => letter.toUpperCase());
  const as = STATS[stat ?? ''] ?? (/(count|errors|invocations|throttles|requests|bytes|sent|received|deleted)$/i.test(metric) ? 'sum' : 'avg');
  return {
    metric: `${awsMetricPrefix(namespace)}.${awsMetricBaseName(metric)}`,
    as,
    ...(as === 'sum' ? { counts: true } : {}),
    splits: at < 0 ? [] : awsDimensions(m[3]!.slice(at + 2)),
  };
}

/** The key without what Dynatrace puts in front of it. */
export const plainKey = (key: string) => key.trim().replace(/^(?:builtin|ext|custom):/, '');

/** Whether the metric is one of Dynatrace's, not one that was sent to it. */
export const isBuiltin = (key: string) => /^builtin:|^dt\./.test(key.trim());

/** Where Opsvorn has what a metric key stands for. */
export function metricSource(key: string): { source: Source; known: boolean } {
  const plain = plainKey(key);
  const cloud = cloudSource(plain);
  if (cloud) return { source: cloud, known: true };
  if (/^dsfm:/.test(plain)) throw new Untranslatable("it is about Dynatrace's own operation");
  if (isBuiltin(key)) {
    const name = SAME[plain] ?? plain;
    const direct = NAMES[name] ?? NAMES[name.replace(/^dt\.(?=host\.|kubernetes\.|synthetic\.)/, '')];
    if (direct) return { source: direct, known: true };
    const part = PARTS.exec(name);
    const other = part && NAMES[`kubernetes.container.${part[2]}`];
    if (other) return { source: { ...other, splits: [part[1] === 'node' ? 'k8s.node.name' : 'k8s.workload.name'], as: 'sum' }, known: true };
    const why = MISSING.find(([re]) => re.test(plain))?.[1];
    throw new Untranslatable(why ?? `Opsvorn has no metric like ${key.trim()}`);
  }
  // A metric that was calculated from requests, sent by an extension or through the API.
  const name = metricName(plain.replace(/^(?:calc|func|jmx|pmi|statsd|python):/, ''));
  return { source: { metric: /^(?:calc|func):/.test(plain) ? snake(name) : name, as: 'avg', splits: [], ...(/[._]count$/i.test(plain) ? { counts: true } : {}) }, known: false };
}
