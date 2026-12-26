// What New Relic's events, attributes and metrics are called in Opsvorn.

import { AWS_NAMESPACES, awsDimensionTag, awsMetricBaseName, awsMetricPrefix } from '../../shared/aws';
import { azureMetricName, azureSnake } from '../../shared/azure';
import { GCP_METRIC_SERVICES } from '../../shared/gcp';
import type { MeasureAgg } from '../../shared/query';
import { logField } from './dql';
import { metricName } from './promql';

/** Where a number comes from. */
export interface Source {
  /** What to know about the number that is shown instead. */
  hint?: string;
  /** The metric; without one the number is measured on logs or spans. */
  metric?: string;
  /** What is measured on those logs or spans; without a field they are counted. */
  field?: string;
  /** How it is put together whatever the query says. */
  agg?: MeasureAgg;
  /** Tags or search terms that are part of the meaning. */
  only?: string;
  /** New Relic's number is this many times ours. */
  scale?: number;
  unit?: string;
  /** Another metric to take off this one, or to divide it by. */
  minus?: string;
  over?: string;
  /** New Relic has what is left of the whole. */
  rest?: boolean;
  /** It counts what happened, so that a sum says how often. */
  counts?: boolean;
  /** The number only grows here, while New Relic's is how much it has grown. */
  rising?: boolean;
  /** Every value is kept, so that there are percentiles. */
  values?: boolean;
  /** New Relic adds up the seconds that something was in use, and this is the share of the time that it was. */
  used?: boolean;
  /** New Relic's number is how many there were for so many seconds. */
  every?: number;
}

/** What an event type, or a family of metrics, has in Opsvorn. */
export interface Table {
  store: 'spans' | 'logs' | 'metrics' | 'alerts';
  /** What it is called in sentences. */
  what: string;
  /** The search that every query starts from. */
  base?: string;
  /** What `count(*)` counts. */
  count?: Source;
  numbers: Record<string, Source>;
  tags: Record<string, string>;
  /** What an attribute that isn't listed is called. */
  other?: (name: string) => string;
  /** The metric that has one series for each value of a tag, to count how many there are. */
  things?: Record<string, string>;
  /** Attributes without a counterpart, with the reason. */
  without?: Array<[RegExp, string]>;
}

const gauge = (metric: string, unit?: string, more: Partial<Source> = {}): Source => ({ metric, ...(unit ? { unit } : {}), ...more });
/** A fraction from 0 to 1 that New Relic shows in percent. */
const share = (metric: string, more: Partial<Source> = {}): Source => gauge(metric, 'fraction', { scale: 100, ...more });
const bytes = (metric: string, more: Partial<Source> = {}): Source => gauge(metric, 'byte', more);
const counter = (metric: string, more: Partial<Source> = {}): Source => ({ metric, counts: true, ...more });
/** Milliseconds that New Relic has in seconds. */
const seconds = (metric: string, more: Partial<Source> = {}): Source => ({ metric, unit: 'millisecond', scale: 0.001, values: true, ...more });
const same = (tag: string, names: string): Record<string, string> => Object.fromEntries(names.split(' ').map((n) => [n, tag]));

// ---------------------------------------------------------------- services

const SPAN_TIME: Source = { field: '@duration', unit: 'millisecond', scale: 0.001 };
const SPAN_MS: Source = { field: '@duration', unit: 'millisecond', scale: 1 };

const SPAN_TAGS: Record<string, string> = {
  ...same('service', 'appName entity.name entityName service.name applicationName'),
  ...same('host', 'host hostname host.name'),
  ...same('http.status_code', 'httpResponseCode response.status response.statusCode http.statusCode http.status_code http.response.status_code response.headers.status'),
  ...same('@url.path', 'request.uri http.target'),
  ...same('@http.request.method', 'request.method http.method http.request.method'),
  ...same('@error.type', 'error.class errorClass'),
  ...same('@error.message', 'error.message errorMessage error.expected.message'),
  ...same('trace_id', 'traceId trace.id'),
  ...same('span_id', 'guid id span.id'),
  ...same('parent_id', 'parentId parent.id'),
  ...same('env', 'environment deployment.environment deployment.environment.name tags.environment tags.Environment'),
  ...same('version', 'service.version tags.version'),
  'span.kind': 'kind',
  kind: 'kind',
  'peer.service': 'peer_service',
};

const INSIDE = 'it is about the calls within a transaction, which Opsvorn shows span by span under Traces';
const SPANS: Omit<Table, 'what' | 'base' | 'count' | 'tags' | 'numbers'> = {
  store: 'spans',
  other: (name) => `@${name}`,
  without: [[/^(?:database|external|queue|gc|datastore)\w*(?:Duration|CallCount|Time|Cumulative)$/, INSIDE]],
};

const TRANSACTION: Table = {
  ...SPANS,
  what: 'transactions',
  base: 'entry:true',
  count: {},
  numbers: { ...Object.fromEntries('duration totalTime webDuration backgroundDuration'.split(' ').map((n) => [n, SPAN_TIME])), 'duration.ms': SPAN_MS },
  tags: { ...SPAN_TAGS, ...same('resource', 'name transactionName transactionUiName request.headers.path') },
};

const SPAN: Table = {
  ...SPANS,
  what: 'spans',
  count: {},
  numbers: { duration: SPAN_TIME, 'duration.ms': SPAN_MS },
  tags: { ...SPAN_TAGS, ...same('operation_name', 'name span.name'), ...same('resource', 'transaction.name transactionName') },
};

// ---------------------------------------------------------------- logs

const LOG_TAGS: Record<string, string> = {
  ...same('message', 'message log'),
  ...same('status', 'level severity log.level loglevel log_level severity.text severity_text levelname'),
  ...same('source', 'logtype log.type'),
  ...same('host', 'hostname host host.name'),
  ...same('service', 'service.name entity.name entityName appName service'),
  ...same('trace_id', 'trace.id traceId trace_id'),
  ...same('span_id', 'span.id spanId span_id'),
  ...same('k8s.cluster.name', 'cluster_name clusterName cluster'),
  ...same('k8s.namespace.name', 'namespace_name namespaceName namespace kubernetes.namespace_name'),
  ...same('k8s.pod.name', 'pod_name podName kubernetes.pod_name'),
  ...same('k8s.container.name', 'container_name containerName kubernetes.container_name'),
};

const LOG: Table = { store: 'logs', what: 'logs', count: {}, numbers: {}, tags: LOG_TAGS, other: logField };

/** An event type of one's own: a log with attributes is what Opsvorn has for it. */
export const customEvent = (name: string): Table => ({ ...LOG, what: `${name} events`, base: `@eventType:${/^[\w-]+$/.test(name) ? name : `"${name.replace(/["\\]/g, '')}"`}`, tags: {}, other: (attribute) => (attribute === 'eventType' ? '@eventType' : `@${attribute}`) });

// ---------------------------------------------------------------- hosts, processes and containers

const HOST_TAGS = same('host', 'host hostname fullHostname displayName entityName entity.name host.name host.hostname entityKey host.fullHostname host.displayName host.id');
const asTag = (name: string) => name.replace(/^(?:label|labels|tags)\./, '');

const cpu = (part: string, more: Partial<Source> = {}): Source => gauge(`system.cpu.${part}`, 'percent', more);
const DISK_NUMBERS: Record<string, Source> = {
  diskUsedPercent: share('system.disk.in_use'),
  diskFreePercent: share('system.disk.in_use', { rest: true }),
  diskUsedBytes: bytes('system.disk.used'),
  diskFreeBytes: bytes('system.disk.free'),
  diskTotalBytes: bytes('system.disk.total'),
  diskUtilizationPercent: gauge('system.io.util', 'percent'),
  totalUtilizationPercent: gauge('system.io.util', 'percent'),
  diskReadsPerSecond: gauge('system.io.r_s'),
  diskWritesPerSecond: gauge('system.io.w_s'),
  readIoPerSecond: gauge('system.io.r_s'),
  writeIoPerSecond: gauge('system.io.w_s'),
  readBytesPerSecond: gauge('system.io.rkb_s', undefined, { scale: 1024 }),
  writeBytesPerSecond: gauge('system.io.wkb_s', undefined, { scale: 1024 }),
};

const HOST: Table = {
  store: 'metrics',
  what: 'hosts',
  numbers: {
    ...DISK_NUMBERS,
    cpuPercent: cpu('idle', { rest: true }),
    cpuSystemPercent: cpu('system'),
    cpuUserPercent: cpu('user'),
    cpuIOWaitPercent: cpu('iowait'),
    cpuIdlePercent: cpu('idle'),
    cpuStealPercent: cpu('stolen'),
    loadAverageOneMinute: gauge('system.load.1'),
    loadAverageFiveMinute: gauge('system.load.5'),
    loadAverageFifteenMinute: gauge('system.load.15'),
    memoryUsedPercent: share('system.mem.pct_usable', { rest: true }),
    memoryFreePercent: share('system.mem.pct_usable'),
    memoryUsedBytes: bytes('system.mem.used'),
    memoryFreeBytes: bytes('system.mem.usable'),
    memoryTotalBytes: bytes('system.mem.total'),
    memoryCachedBytes: bytes('system.mem.cached'),
    swapUsedBytes: bytes('system.swap.used'),
    swapFreeBytes: bytes('system.swap.free'),
    swapTotalBytes: bytes('system.swap.total'),
    uptime: gauge('system.uptime', 'second'),
    coreCount: gauge('system.cpu.num_cores'),
    processorCount: gauge('system.cpu.num_cores'),
  },
  tags: { ...HOST_TAGS, awsRegion: 'region', region: 'region', environment: 'env' },
  other: asTag,
  things: { host: 'system.uptime' },
};

const STORAGE: Table = { ...HOST, what: 'disks', numbers: DISK_NUMBERS, tags: { ...HOST.tags, ...same('mount', 'mountPoint mount'), device: 'device' }, things: { host: 'system.uptime', mount: 'system.disk.total', device: 'system.disk.total' } };

const NETWORK: Table = {
  ...HOST,
  what: 'networks',
  numbers: {
    transmitBytesPerSecond: gauge('system.net.bytes_sent', 'byte/second'),
    receiveBytesPerSecond: gauge('system.net.bytes_rcvd', 'byte/second'),
    transmitPacketsPerSecond: { metric: 'system.net.packets_out.count', unit: 'packet/second', counts: true, every: 1 },
    receivePacketsPerSecond: { metric: 'system.net.packets_in.count', unit: 'packet/second', counts: true, every: 1 },
    transmitErrorsPerSecond: { metric: 'system.net.errors', counts: true, every: 1 },
    receiveErrorsPerSecond: { metric: 'system.net.errors', counts: true, every: 1 },
  },
  tags: { ...HOST.tags, ...same('device', 'interfaceName entityAndInterface') },
};

const PROCESS: Table = {
  ...HOST,
  what: 'processes',
  numbers: {
    cpuPercent: share('process.cpu.utilization'),
    memoryResidentSizeBytes: bytes('process.memory.usage'),
    memoryVirtualSizeBytes: bytes('process.memory.virtual'),
    threadCount: gauge('process.threads'),
    fileDescriptorCount: gauge('process.open_file_descriptor.count'),
  },
  tags: { ...HOST.tags, ...same('process.executable.name', 'processDisplayName commandName processName'), commandLine: 'process.command_line', processId: 'process.pid', userName: 'process.owner', containerName: 'container.name' },
  things: { ...HOST.things, 'process.executable.name': 'process.memory.usage', 'process.pid': 'process.memory.usage' },
};

const CONTAINER: Table = {
  ...HOST,
  what: 'containers',
  numbers: {
    cpuPercent: share('container.cpu.utilization'),
    cpuUsedCoresPercent: share('container.cpu.utilization'),
    memoryUsageBytes: bytes('container.memory.usage'),
    memoryResidentSizeBytes: bytes('container.memory.usage'),
    memorySizeLimitBytes: bytes('container.memory.usage.limit'),
    memoryUsageLimitPercent: share('container.memory.usage', { over: 'container.memory.usage.limit' }),
    networkRxBytesPerSecond: { metric: 'container.network.io.usage.rx_bytes', unit: 'byte/second', counts: true, every: 1 },
    networkTxBytesPerSecond: { metric: 'container.network.io.usage.tx_bytes', unit: 'byte/second', counts: true, every: 1 },
    restartCount: gauge('container.restarts'),
  },
  tags: { ...HOST.tags, ...same('container.name', 'name containerName container.name'), ...same('container.id', 'containerId container.id'), ...same('container.image.name', 'imageName image.name') },
  things: { ...HOST.things, 'container.name': 'container.cpu.utilization', 'container.id': 'container.cpu.utilization', 'container.image.name': 'container.cpu.utilization' },
};

// ---------------------------------------------------------------- Kubernetes

const K8S_TAGS: Record<string, string> = {
  ...same('k8s.cluster.name', 'clusterName cluster_name'),
  ...same('k8s.namespace.name', 'namespaceName namespace namespace_name'),
  ...same('k8s.pod.name', 'podName pod_name pod'),
  ...same('k8s.container.name', 'containerName container_name'),
  ...same('k8s.node.name', 'nodeName node_name node'),
  deploymentName: 'k8s.deployment.name',
  replicasetName: 'k8s.replicaset.name',
  statefulsetName: 'k8s.statefulset.name',
  daemonsetName: 'k8s.daemonset.name',
  jobName: 'k8s.job.name',
  cronjobName: 'k8s.cronjob.name',
  serviceName: 'k8s.service.name',
  pvcName: 'k8s.persistentvolumeclaim.name',
  volumeName: 'k8s.volume.name',
};

const K8S_THINGS: Record<string, string> = {
  'k8s.pod.name': 'k8s.pod.phase',
  'k8s.container.name': 'k8s.container.ready',
  'k8s.node.name': 'k8s.node.condition_ready',
  'k8s.cluster.name': 'k8s.node.condition_ready',
  'k8s.namespace.name': 'k8s.namespace.phase',
  'k8s.deployment.name': 'k8s.deployment.desired',
  'k8s.replicaset.name': 'k8s.replicaset.desired',
  'k8s.statefulset.name': 'k8s.statefulset.desired_pods',
  'k8s.daemonset.name': 'k8s.daemonset.desired_scheduled_nodes',
  'k8s.job.name': 'k8s.job.active_pods',
  'k8s.persistentvolumeclaim.name': 'k8s.volume.capacity',
};

const kubernetes = (what: string, own: string, numbers: Record<string, Source>, tags: Record<string, string> = {}): Table => ({
  store: 'metrics',
  what,
  numbers,
  tags: { ...K8S_TAGS, ...(own ? same(own, 'entityName entity.name displayName') : {}), ...tags },
  other: asTag,
  things: K8S_THINGS,
});

const LIMITS = { cpu: 'k8s.container.cpu_limit', memory: 'k8s.container.memory_limit' };
const WANTED = { cpu: 'k8s.container.cpu_request', memory: 'k8s.container.memory_request' };
const network = (metric: string, direction: string): Source => ({ metric, only: `direction:${direction}`, unit: 'byte/second', counts: true, every: 1 });
const replicas = (kind: string, desired: string, there: Record<string, string>): Record<string, Source> => ({
  podsDesired: gauge(`k8s.${kind}.${desired}`),
  ...Object.fromEntries(Object.entries(there).map(([name, metric]) => [name, gauge(`k8s.${kind}.${metric}`)])),
  podsMissing: gauge(`k8s.${kind}.${desired}`, undefined, { minus: `k8s.${kind}.${there.podsReady ?? there.podsAvailable}` }),
  podsUnavailable: gauge(`k8s.${kind}.${desired}`, undefined, { minus: `k8s.${kind}.${there.podsAvailable ?? there.podsReady}` }),
});

const K8S: Record<string, Table> = {
  Container: kubernetes('Kubernetes containers', 'k8s.container.name', {
    cpuUsedCores: gauge('container.cpu.usage'),
    cpuLimitCores: gauge(LIMITS.cpu),
    cpuRequestedCores: gauge(WANTED.cpu),
    cpuCoresUtilization: gauge('container.cpu.usage', 'fraction', { over: LIMITS.cpu, scale: 100 }),
    requestedCpuCoresUtilization: gauge('container.cpu.usage', 'fraction', { over: WANTED.cpu, scale: 100 }),
    memoryUsedBytes: bytes('container.memory.usage'),
    memoryWorkingSetBytes: bytes('container.memory.working_set'),
    memoryLimitBytes: bytes(LIMITS.memory),
    memoryRequestedBytes: bytes(WANTED.memory),
    memoryUtilization: gauge('container.memory.usage', 'fraction', { over: LIMITS.memory, scale: 100 }),
    memoryWorkingSetUtilization: gauge('container.memory.working_set', 'fraction', { over: LIMITS.memory, scale: 100 }),
    requestedMemoryUtilization: gauge('container.memory.usage', 'fraction', { over: WANTED.memory, scale: 100 }),
    requestedMemoryWorkingSetUtilization: gauge('container.memory.working_set', 'fraction', { over: WANTED.memory, scale: 100 }),
    restartCount: gauge('k8s.container.restarts'),
    restartCountDelta: gauge('k8s.container.restarts', undefined, { rising: true }),
    fsUsedBytes: bytes('container.filesystem.usage'),
    isReady: gauge('k8s.container.ready'),
  }, { status: 'k8s.container.status.state', reason: 'k8s.container.status.reason' }),
  Pod: kubernetes('pods', 'k8s.pod.name', {
    'net.rxBytesPerSecond': network('k8s.pod.network.io', 'receive'),
    'net.txBytesPerSecond': network('k8s.pod.network.io', 'transmit'),
  }, { status: 'pod_phase' }),
  Node: kubernetes('nodes', 'k8s.node.name', {
    cpuUsedCores: gauge('k8s.node.cpu.usage'),
    allocatableCpuCores: gauge('k8s.node.allocatable_cpu'),
    capacityCpuCores: gauge('k8s.node.allocatable_cpu'),
    allocatableCpuCoresUtilization: gauge('k8s.node.cpu.usage', 'fraction', { over: 'k8s.node.allocatable_cpu', scale: 100 }),
    memoryUsedBytes: bytes('k8s.node.memory.usage'),
    memoryWorkingSetBytes: bytes('k8s.node.memory.working_set'),
    allocatableMemoryBytes: bytes('k8s.node.allocatable_memory'),
    capacityMemoryBytes: bytes('k8s.node.allocatable_memory'),
    allocatableMemoryUtilization: gauge('k8s.node.memory.working_set', 'fraction', { over: 'k8s.node.allocatable_memory', scale: 100 }),
    allocatablePods: gauge('k8s.node.allocatable_pods'),
    capacityPods: gauge('k8s.node.allocatable_pods'),
    fsUsedBytes: bytes('k8s.node.filesystem.usage'),
    fsCapacityBytes: bytes('k8s.node.filesystem.capacity'),
    fsAvailableBytes: bytes('k8s.node.filesystem.available'),
    fsCapacityUtilization: gauge('k8s.node.filesystem.usage', 'fraction', { over: 'k8s.node.filesystem.capacity', scale: 100 }),
    'net.rxBytesPerSecond': network('k8s.node.network.io', 'receive'),
    'net.txBytesPerSecond': network('k8s.node.network.io', 'transmit'),
    'condition.Ready': gauge('k8s.node.condition_ready'),
    'condition.DiskPressure': gauge('k8s.node.condition_disk_pressure'),
    'condition.MemoryPressure': gauge('k8s.node.condition_memory_pressure'),
    'condition.PIDPressure': gauge('k8s.node.condition_pid_pressure'),
  }),
  Deployment: kubernetes('deployments', 'k8s.deployment.name', replicas('deployment', 'desired', { podsAvailable: 'available', podsReady: 'available', podsTotal: 'available' })),
  Replicaset: kubernetes('replica sets', 'k8s.replicaset.name', replicas('replicaset', 'desired', { podsReady: 'available', podsAvailable: 'available', podsTotal: 'available' })),
  Statefulset: kubernetes('stateful sets', 'k8s.statefulset.name', replicas('statefulset', 'desired_pods', { podsReady: 'ready_pods', podsCurrent: 'current_pods', podsTotal: 'current_pods', podsUpdated: 'updated_pods' })),
  Daemonset: kubernetes('daemon sets', 'k8s.daemonset.name', replicas('daemonset', 'desired_scheduled_nodes', { podsReady: 'ready_nodes', podsAvailable: 'ready_nodes', podsScheduled: 'current_scheduled_nodes', podsMisscheduled: 'misscheduled_nodes' })),
  Namespace: kubernetes('namespaces', 'k8s.namespace.name', {}),
  Cluster: kubernetes('clusters', 'k8s.cluster.name', {}),
  Service: kubernetes('Kubernetes services', 'k8s.service.name', {}),
  Endpoint: kubernetes('endpoints', '', {}),
  Job: kubernetes('jobs', 'k8s.job.name', { activePods: gauge('k8s.job.active_pods'), failedPods: gauge('k8s.job.failed_pods'), succeededPods: gauge('k8s.job.successful_pods'), specCompletions: gauge('k8s.job.desired_successful_pods') }),
  Cronjob: kubernetes('cron jobs', 'k8s.cronjob.name', {}),
  Hpa: kubernetes('autoscalers', 'k8s.hpa.name', { currentReplicas: gauge('k8s.hpa.current_replicas'), desiredReplicas: gauge('k8s.hpa.desired_replicas'), minReplicas: gauge('k8s.hpa.min_replicas'), maxReplicas: gauge('k8s.hpa.max_replicas') }),
  Volume: kubernetes('volumes', 'k8s.volume.name', {
    fsCapacityBytes: bytes('k8s.volume.capacity'),
    fsAvailableBytes: bytes('k8s.volume.available'),
    fsUsedBytes: bytes('k8s.volume.capacity', { minus: 'k8s.volume.available' }),
    fsUsedPercent: gauge('k8s.volume.available', 'fraction', { over: 'k8s.volume.capacity', scale: 100, rest: true }),
  }),
};

// ---------------------------------------------------------------- synthetic tests and the browser

const CHECK: Table = {
  store: 'metrics',
  what: 'synthetic tests',
  count: counter('synthetics.check.count'),
  numbers: { duration: { metric: 'synthetics.check.duration', unit: 'millisecond', scale: 1, values: true } },
  tags: { ...same('monitor', 'monitorName entityName entity.name'), monitorId: 'monitor_id', ...same('location', 'location locationLabel'), type: 'type', result: 'status' },
  things: { monitor: 'synthetics.check.count', location: 'synthetics.check.count' },
  without: [[/^error|^typeLabel$|^custom\./, 'it is about the outcome of a single run, which Opsvorn shows on the page of each test']],
};

const NOT_COUNTED = "Opsvorn's figures on real users aren't split by it";
const BROWSER: Omit<Table, 'numbers' | 'what'> = {
  store: 'metrics',
  tags: {
    ...same('view', 'pageUrl browserTransactionName targetUrl currentUrl groupedPageUrl targetGroupedUrl browserInteractionName'),
    ...same('app', 'appName entity.name entityName'),
    userAgentName: 'browser',
    userAgentOS: 'os',
    deviceType: 'device',
    environment: 'env',
    releaseIds: 'version',
  },
  things: { view: 'rum.view.count', app: 'rum.view.count' },
  without: [[/^countryCode$|^city$|^regionCode$|^asn|^userAgentVersion$|^domain$|^session|^user|^connectionType$|^elementTag/i, NOT_COUNTED]],
};

const VITALS: Record<string, Source> = {
  duration: seconds('rum.view.loading_time'),
  backendDuration: seconds('rum.view.ttfb'),
  largestContentfulPaint: seconds('rum.view.lcp'),
  firstContentfulPaint: seconds('rum.view.fcp'),
  interactionToNextPaint: { metric: 'rum.view.inp', unit: 'millisecond', scale: 1, values: true },
  firstInputDelay: { metric: 'rum.view.inp', unit: 'millisecond', scale: 1, values: true, hint: 'The first input delay became the interaction to next paint, which has taken its place in Core Web Vitals' },
  cumulativeLayoutShift: { metric: 'rum.view.cls', values: true },
  timeToFirstByte: seconds('rum.view.ttfb'),
};

const VIEWS: Table = { ...BROWSER, what: 'page views', count: counter('rum.view.count'), numbers: VITALS };
const REQUESTS: Table = {
  ...BROWSER,
  what: "the browser's requests",
  count: { metric: 'rum.resource.duration', only: 'resource_type IN (xhr, fetch)', agg: 'count', counts: true },
  numbers: { duration: seconds('rum.resource.duration', { only: 'resource_type IN (xhr, fetch)' }), timeToSettle: seconds('rum.resource.duration', { only: 'resource_type IN (xhr, fetch)' }) },
  tags: { ...BROWSER.tags, ...same('host', 'domain hostname requestUrl'), ...same('status_class', 'httpResponseCode status') },
  without: [],
};

// ---------------------------------------------------------------- event types

const EVENTS: Record<string, Table> = {
  Transaction: TRANSACTION,
  TransactionError: { ...TRANSACTION, what: 'failed transactions', base: 'entry:true status:error' },
  Span: SPAN,
  SpanEvent: SPAN,
  Log: LOG,
  LogExtendedRecord: LOG,
  SystemSample: HOST,
  StorageSample: STORAGE,
  NetworkSample: NETWORK,
  ProcessSample: PROCESS,
  ContainerSample: CONTAINER,
  ...Object.fromEntries(Object.entries(K8S).map(([kind, t]) => [`K8s${kind}Sample`, t])),
  SyntheticCheck: CHECK,
  PageView: VIEWS,
  PageViewTiming: VIEWS,
  BrowserInteraction: VIEWS,
  AjaxRequest: REQUESTS,
  JavaScriptError: { ...BROWSER, what: 'browser errors', count: counter('rum.error.count'), numbers: {}, without: [...BROWSER.without!, [/^error|^stack/, 'it is about single errors, which Opsvorn groups under Errors']] },
  PageAction: { ...BROWSER, what: 'page actions', count: counter('rum.action.count'), numbers: {}, without: [...BROWSER.without!, [/^(?!action$)/, "Opsvorn's figures on page actions have no attributes of their own"]] },
  NrAiIncident: { store: 'alerts', what: 'incidents', count: {}, numbers: {}, tags: {} },
  NrAiIssue: { store: 'alerts', what: 'issues', count: {}, numbers: {}, tags: {} },
};

const REFUSED: Array<[RegExp, string]> = [
  [/^Nr[A-Z]/, "it is about New Relic's own usage"],
  [/^NR_SAP_|^SAP/, 'it comes from the SAP agent of New Relic, which has no counterpart'],
  [/^Mobile/, "it is about mobile apps, which Opsvorn doesn't measure"],
  [/^Synthetic/, 'it is about the single requests or the locations of synthetic tests, which Opsvorn shows on the page of each test'],
  [/^(?:Azure|Aws|Gcp)[A-Z]\w*Sample$|^(?:Compute|BlockDevice|Datastore|LoadBalancer|Queue|Serverless|AutoScaling\w*|PrivateNetwork|ApiGateway|Finance|Dns|HealthCheck)Sample$/, "it uses New Relic's older cloud integration: pick the metric of the same name from Opsvorn's cloud integration"],
  [/^InfrastructureEvent$/, 'it lists changes, which Opsvorn shows under Events'],
  [/^K8s/, "it is about Kubernetes' own components: pick a metric that Opsvorn's agent collects from them"],
  [/^Vulnerability$/, 'it lists vulnerabilities, which Opsvorn shows under Security'],
  [/^Llm/, 'it is about calls of language models, which Opsvorn records as spans'],
  [/Sample(?:Metrics)?$/, 'it comes from one of the integrations of New Relic: pick a metric of the same integration in Opsvorn'],
];

export function eventTable(name: string): Table | { refused: string } {
  const table = Object.hasOwn(EVENTS, name) ? EVENTS[name] : undefined;
  return table ?? REFUSED.filter(([re]) => re.test(name)).map(([, refused]) => ({ refused }))[0] ?? customEvent(name);
}

// ---------------------------------------------------------------- the names of metrics

export interface Found {
  source: Source;
  table: Table;
}

const cleanTag = (name: string) => name.replace(/[^\w./-]+/g, '_').replace(/^[^A-Za-z]+/, '').slice(0, 100) || 'name';

/** `k8s.podName` on metrics is what the events call `podName`. */
const ownNames = (tags: Record<string, string>, prefixes: string[]) => Object.fromEntries(Object.entries(tags).flatMap(([name, tag]) => [[name, tag], ...prefixes.map((p) => [`${p}.${name}`, tag])]));

const ANY_TAGS: Record<string, string> = {
  ...ownNames(K8S_TAGS, ['k8s', 'k8s.entity']),
  ...same('service', 'service.name appName entity.name entityName apm.application.name label.service'),
  ...same('host', 'host.name hostname host instanceName host.hostname host.displayName host.id fullHostname k8s.node.name instance.name'),
  ...same('env', 'environment deployment.environment deployment.environment.name'),
  ...same('container.name', 'container.name containerName docker.containerName'),
  'service.version': 'version',
  'mobileApp.name': 'app',
};

export const OTHERS: Table = { store: 'metrics', what: 'metrics', numbers: {}, tags: ANY_TAGS, other: (name) => cleanTag(asTag(name)), things: { ...K8S_THINGS, host: 'system.uptime', 'container.name': 'container.cpu.utilization' } };
const ERRORS: Table = EVENTS.TransactionError as Table;
const spans = (what: string, base: string): Table => ({ ...SPAN, what, base });

const APM: Record<string, Found> = {
  'transaction.duration': { source: SPAN_TIME, table: TRANSACTION },
  'transaction.error.count': { source: {}, table: ERRORS },
  'error.count': { source: {}, table: ERRORS },
  'instance.count': { source: gauge('process.cpu.utilization'), table: OTHERS },
  'cpu.usertime.utilization': { source: gauge('process.cpu.utilization', 'fraction', { scale: 1, used: true }), table: OTHERS },
  'cpu.usertime': { source: gauge('process.cpu.utilization', 'fraction', { scale: 1, used: true }), table: OTHERS },
  'memory.physical': { source: bytes('process.memory.usage', { scale: 1 / 1_048_576 }), table: OTHERS },
  'memory.heap.used': { source: bytes('jvm.heap_memory', { scale: 1 / 1_048_576 }), table: OTHERS },
  'memory.heap.max': { source: bytes('jvm.heap_memory_max', { scale: 1 / 1_048_576 }), table: OTHERS },
  'memory.heap.committed': { source: bytes('jvm.memory.committed', { only: 'jvm.memory.type:heap', scale: 1 / 1_048_576 }), table: OTHERS },
  'memory.nonheap.used': { source: bytes('jvm.non_heap_memory', { scale: 1 / 1_048_576 }), table: OTHERS },
  'datastore.operation.duration': { source: SPAN_TIME, table: spans('calls of databases', 'kind:client @db.system:*') },
  'external.host.duration': { source: SPAN_TIME, table: spans('calls of other services', 'kind:client -@db.system:*') },
};

const GOLDEN: Record<string, Found> = {
  'apm.application.throughput': { source: { every: 60 }, table: TRANSACTION },
  'apm.application.errorRate': { source: { agg: 'error_rate', unit: 'percent' }, table: TRANSACTION },
  'apm.application.responseTimeMs': { source: SPAN_MS, table: TRANSACTION },
  'browser.application.pageLoadSeconds': { source: VITALS.duration!, table: VIEWS },
  'browser.application.throughputPpm': { source: counter('rum.view.count', { every: 60 }), table: VIEWS },
  'browser.application.errors': { source: counter('rum.error.count'), table: VIEWS },
  'browser.application.largestContentfulPaint75PercentileS': { source: { ...VITALS.largestContentfulPaint, agg: 'p75' }, table: VIEWS },
  'browser.application.firstInputDelay75PercentileMs': { source: { ...VITALS.firstInputDelay, agg: 'p75' }, table: VIEWS },
  'infra.host.cpuUsage': { source: HOST.numbers.cpuPercent!, table: HOST },
  'infra.host.memoryUsage': { source: HOST.numbers.memoryUsedPercent!, table: HOST },
  'infra.host.storageUsage': { source: HOST.numbers.diskUsedPercent!, table: HOST },
  'infra.host.networkTrafficTx': { source: NETWORK.numbers.transmitBytesPerSecond!, table: NETWORK },
  'infra.host.networkTrafficRx': { source: NETWORK.numbers.receiveBytesPerSecond!, table: NETWORK },
  'synth.monitor.medianDurationS': { source: { metric: 'synthetics.check.duration', unit: 'millisecond', scale: 0.001, agg: 'p50', values: true }, table: CHECK },
  'synth.monitor.failures': { source: counter('synthetics.check.count', { only: 'status:down' }), table: CHECK },
};

const NO_METRIC: Array<[RegExp, string]> = [
  [/^newrelic\.timeslice\.value$/, "it reads one of the agent's timeslice metrics by name, which has no counterpart: add a chart of the traces or the runtime metrics of the service instead"],
  [/^apm\.service\.overview\./, "it shows how a service's time splits up, which Opsvorn shows on the page of the service"],
  [/^apm\.mobile\.|^newrelic\.goldenmetrics\.mobile\./, "it is about mobile apps, which Opsvorn doesn't measure"],
  [/^newrelic\.|^apm\./, "it is one of New Relic's own metrics without a counterpart"],
];

// ---------------------------------------------------------------- clouds

/** What New Relic calls the entity of an AWS namespace that Opsvorn has no page for. */
const AWS_RESOURCES: Record<string, string> = Object.fromEntries(
  `dms ReplicationInstanceIdentifier|redshift ClusterIdentifier|docdb DBInstanceIdentifier|neptune DBInstanceIdentifier|amazonmq Broker|glue JobName|sagemaker EndpointName
|appsync GraphQLAPIId|cognito UserPool|transitgateway TransitGateway|vpn VpnId|dx ConnectionId|waf WebACL|wafv2 WebACL|athena WorkGroup|batch JobQueue|cassandra TableName
|elasticmapreduce JobFlowId|fsx FileSystemId|gamelift FleetId|iot RuleName|mediaconvert Queue|workspaces WorkspaceId|networkfirewall FirewallName|storagegateway GatewayName
|appstream Fleet|datasync TaskId|codebuild ProjectName|kinesisanalytics Application|lex BotName|connect InstanceId|elasticbeanstalk EnvironmentName|certificatemanager CertificateArn
|backup BackupVaultName|bedrock ModelId|vpclattice Service|apprunner ServiceName|globalaccelerator Accelerator|emrserverless ApplicationId|dax ClusterId|timestream TableName|ses ConfigurationSetName`
    .split('|')
    .map((x) => x.trim().split(' ') as [string, string]),
);

const cloud = (what: string, tags: Record<string, string>, other: (name: string) => string): Table => ({ store: 'metrics', what, numbers: {}, tags, other });
const last = (name: string) => name.slice(name.lastIndexOf('.') + 1);

function aws(name: string): Found | null {
  const parts = name.replace(/^aws\.+(?:aws\.)?/, '').replace(/\.by[A-Z]\w*$/, '').split('.');
  let at = parts.findIndex((p) => /^[A-Z\d]/.test(p));
  if (at < 1) at = parts.length - 1;
  if (at < 1) return null;
  const levels = parts.slice(0, at);
  const space = levels.join('/') === 'ecs/containerinsights' ? 'ECS/ContainerInsights' : levels[0] === 'containerinsights' ? 'ContainerInsights' : `AWS/${levels.join('/')}`;
  const prefix = awsMetricPrefix(space);
  const resource = AWS_NAMESPACES.find((n) => awsMetricPrefix(n.namespace) === prefix)?.resourceDimension ?? AWS_RESOURCES[levels[0]!];
  return {
    source: { metric: `${prefix}.${awsMetricBaseName(parts.slice(at).join('.'))}`, counts: true },
    table: cloud('AWS metrics', { ...same(resource ? cleanTag(awsDimensionTag(resource)) : 'name', 'entity.name entityName displayName'), ...same('region', 'aws.region aws.awsRegion awsRegion'), ...same('aws_account', 'aws.accountId aws.awsAccountId') }, (n) => cleanTag(awsDimensionTag(last(n)))),
  };
}

function azure(name: string, type?: string): Found | null {
  const rest = name.slice('azure.'.length);
  const known = type?.toLowerCase().replace(/^microsoft\./, '');
  const parts = rest.split('.');
  const own = known && rest.toLowerCase().startsWith(`${known.replace(/\//g, '.')}.`) ? known.split('/').join('.').split('.').length : parts.length - (last(rest) === 'Sec' ? 2 : 1);
  if (own < 1) return null;
  const metric = azureMetricName(`microsoft.${known ?? parts.slice(0, own).join('/')}`, parts.slice(own).join('.'));
  if (!metric) return null;
  return {
    source: { metric, counts: true },
    table: cloud('Azure metrics', { ...same('name', 'entity.name entityName azure.resourceName displayName'), 'azure.resourceGroup': 'resource_group', 'azure.subscriptionId': 'subscription_id', 'azure.resourceType': 'type', 'azure.regionName': 'region', 'azure.region': 'region' }, (n) => cleanTag(last(n).toLowerCase())),
  };
}

function gcp(name: string): Found | null {
  const [service, ...path] = name.slice('gcp.'.length).split('.');
  if (!service || !path.length) return null;
  const short = GCP_METRIC_SERVICES.find((s) => s.prefix.split('.')[0] === service)?.short ?? service;
  return { source: { metric: `gcp.${short}.${path.map(azureSnake).join('.')}`, counts: true }, table: cloud('Google Cloud metrics', { ...same('name', 'entity.name entityName') }, (n) => cleanTag(azureSnake(last(n)))) };
}

const KIND = (kind: string) => K8S[kind[0]!.toUpperCase() + kind.slice(1).toLowerCase()];

/** Where the numbers of a metric come from; `type` is the Azure resource type the query names. */
export function metricTable(name: string, type?: string): Found | { refused: string } {
  const apm = /^apm\.service\.(.+)$/.exec(name);
  if (apm && Object.hasOwn(APM, apm[1]!)) return APM[apm[1]!]!;
  const golden = /^newrelic\.goldenmetrics\.(.+)$/.exec(name);
  if (golden && Object.hasOwn(GOLDEN, golden[1]!)) return GOLDEN[golden[1]!]!;
  for (const [re, refused] of NO_METRIC) if (re.test(name)) return { refused };
  const kube = /^k8s\.([a-z]+)\.(.+)$/i.exec(name);
  const kind = kube && KIND(kube[1]!);
  if (kind && Object.hasOwn(kind.numbers, kube[2]!)) return { source: kind.numbers[kube[2]!]!, table: { ...kind, tags: ownNames(kind.tags, ['k8s']) } };
  const host = /^host\.(?:(?:disk|net|process)\.)?(.+)$/.exec(name);
  for (const table of host ? [HOST, STORAGE, NETWORK] : []) if (Object.hasOwn(table.numbers, host![1]!)) return { source: table.numbers[host![1]!]!, table };
  const container = /^(?:docker\.)?container\.(\w+)$/.exec(name);
  if (container && Object.hasOwn(CONTAINER.numbers, container[1]!)) return { source: CONTAINER.numbers[container[1]!]!, table: CONTAINER };
  const found = /^aws\./.test(name) ? aws(name) : /^azure\./.test(name) ? azure(name, type) : /^gcp\./.test(name) ? gcp(name) : null;
  if (found) return found;
  if (/%|\*/.test(name)) return { refused: 'it takes every metric whose name begins alike, which has no counterpart' };
  return { source: { metric: metricName(name), counts: true }, table: OTHERS };
}
