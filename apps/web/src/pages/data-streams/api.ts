import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { Severity } from '@shared/types';
import { http } from '../../lib/api';

// Response shapes of /api/v1/data-streams (apps/server/src/telemetry/datastreams/queries.ts).

export interface Latency {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  avg: number | null;
  count: number;
}

export type LagTrend = 'caught_up' | 'draining' | 'growing' | 'steady';

export interface PartitionLag {
  partition: number;
  produce: number | null;
  commit: number | null;
  lag: number;
  lagSeconds: number | null;
}

export interface LagView {
  group: string;
  env: string;
  lag: number;
  lagSeconds: number | null;
  drainSeconds: number | null;
  trend: LagTrend;
  basis: 'offsets' | 'lag_metric' | 'depth';
  produceRate: number | null;
  consumeRate: number | null;
  partitions: PartitionLag[];
}

export interface DsmFilters {
  envs: string[];
  systems: string[];
  services: string[];
  queues: Array<{ system: string; topic: string }>;
}

export interface MapNode {
  id: string;
  kind: 'service' | 'queue' | 'group';
  label: string;
  system?: string;
  service?: string;
  inRate: number;
  outRate: number;
  errors: number;
  maxLagSeconds: number | null;
  lag: number | null;
}

export interface MapEdge {
  id: string;
  from: string;
  to: string;
  kind: 'produce' | 'consume';
  service: string;
  system: string;
  topic: string;
  group: string;
  messages: number;
  rate: number;
  errors: number;
  unlinked: number;
  payloadAvg: number | null;
  latency: Latency;
  pathLatency: Latency | null;
  lag: LagView | null;
  pathways: number;
}

export interface MapResponse {
  from: number;
  to: number;
  nodes: MapNode[];
  edges: MapEdge[];
}

export interface ChainEntry {
  service: string;
  direction: 'in' | 'out';
  system: string;
  destination: string;
  group?: string;
}

export interface PathwaySummary {
  hash: string;
  service: string;
  direction: 'in' | 'out';
  system: string;
  destination: string;
  group: string;
  hops: number;
  chain: ChainEntry[];
  sources: string;
  messages: number;
  rate: number;
  errors: number;
  unlinked: number;
  e2e: Latency;
  edge: Latency;
  spark: Array<number | null>;
  lastSeen: number;
}

export interface PathwayList {
  from: number;
  to: number;
  step: number;
  pathways: PathwaySummary[];
  total: number;
}

export interface HopView {
  hash: string;
  service: string;
  direction: 'in' | 'out';
  system: string;
  destination: string;
  group: string;
  messages: number;
  errors: number;
  edge: Latency;
  path: Latency;
  baselineEdgeP95: number | null;
  baselinePathP95: number | null;
  offset: number;
}

export interface Bottleneck {
  hop: number;
  service: string;
  destination: string;
  direction: string;
  deltaMs: number;
  share: number;
  before: number;
  after: number;
  totalBefore: number;
  totalAfter: number;
}

export interface PathwayDetail {
  from: number;
  to: number;
  step: number;
  pathway: {
    hash: string;
    parentHash: string;
    service: string;
    direction: 'in' | 'out';
    system: string;
    destination: string;
    group: string;
    hops: number;
    chain: ChainEntry[];
    sources: string;
    firstSeen: number;
    lastSeen: number;
  };
  hops: HopView[];
  bottleneck: Bottleneck | null;
  slowestHop: number;
  timeseries: Array<{ t: number; messages: number; rate: number; errors: number; p50: number | null; p95: number | null; p99: number | null; edgeP95: number | null }>;
  samples: Array<{ traceId: string; spanId: string; at: number; e2eMs: number | null; edgeMs: number | null; error: boolean }>;
  children: Array<{ hash: string; service: string; direction: 'in' | 'out'; system: string; destination: string; group: string; messages: number; e2e: Latency }>;
  totals: { messages: number; errors: number; rate: number; e2e: Latency };
}

export interface QueueSummary {
  system: string;
  topic: string;
  producers: string[];
  consumers: Array<{ group: string; services: string[] }>;
  inRate: number;
  outRate: number;
  /** Rates counted from broker offsets because no traced service produces (or consumes, for some groups). */
  fromOffsets: { inRate: boolean; outRate: boolean };
  errors: number;
  payloadAvg: number | null;
  queueLatency: Latency;
  lag: number | null;
  maxLagSeconds: number | null;
  trend: LagTrend | null;
}

export interface QueueGroup {
  group: string;
  services: string[];
  messages: number;
  rate: number;
  /** Messages counted from the group's committed offsets (nobody traces it). */
  fromOffsets: boolean;
  errors: number;
  unlinked: number;
  queueLatency: Latency;
  e2e: Latency;
  lag: LagView | null;
  timeline: Array<{ t: number; lag: number | null; lagSeconds: number | null }>;
}

export interface QueueDetail {
  from: number;
  to: number;
  step: number;
  system: string;
  topic: string;
  producers: Array<{ service: string; messages: number; rate: number; errors: number; payloadAvg: number | null; payload: Latency; pathways: number }>;
  groups: QueueGroup[];
  throughput: Array<{ t: number; produced: number; consumed: number; queueP95: number | null; payloadAvg: number | null }>;
  payload: Latency;
  totals: { inRate: number; outRate: number; fromOffsets: { inRate: boolean; outRate: boolean }; lag: number | null; maxLagSeconds: number | null };
  schemas: Array<{ schemaId: string; name: string | null; type: string | null; services: string[]; messages: number; firstSeen: number; lastSeen: number }>;
  samples: Array<{
    traceId: string;
    spanId: string;
    service: string;
    direction: string;
    env: string;
    at: number;
    partition: number | null;
    offset: number | null;
    key: string | null;
    payloadBytes: number | null;
    schemaId: string | null;
  }>;
}

export interface ServiceStreams {
  service: string;
  from: number;
  to: number;
  known: boolean;
  inbound: Array<{
    system: string;
    topic: string;
    group: string;
    producers: string[];
    messages: number;
    rate: number;
    errors: number;
    unlinked: number;
    queueLatency: Latency;
    e2e: Latency;
    lag: LagView | null;
  }>;
  outbound: Array<{
    system: string;
    topic: string;
    consumers: Array<{ service: string; group: string; rate: number; queueLatency: Latency }>;
    messages: number;
    rate: number;
    errors: number;
    payloadAvg: number | null;
    serviceTime: Latency;
  }>;
  pathways: number;
}

export interface SetupStatus {
  checkpoints: { lastHour: number; pending: number; linked: number; duplicates: number };
  pathways: { total: number; bySource: Record<string, number> };
  datadog: { hashes: number; pending: number; lastStats: number | null };
  backlog: Array<{ source: string; queues: number; last: number }>;
  lagMetrics: string[];
  monitors: number;
  systems: Array<{ system: string; pathways: number; lastSeen: number }>;
}

export const DSM_RULES = ['e2e_latency', 'lag_seconds', 'throughput_drop', 'consumer_stopped'] as const;
export type DsmRule = (typeof DSM_RULES)[number];
export const DSM_PERCENTILES = ['p50', 'p75', 'p90', 'p95', 'p99'] as const;
export type DsmState = 'ok' | 'warn' | 'alert' | 'no_data';

export interface DsmMonitorInput {
  name: string;
  rule: DsmRule;
  enabled: boolean;
  pathway: string;
  system: string;
  topic: string;
  group: string;
  env: string;
  percentile: (typeof DSM_PERCENTILES)[number];
  windowMinutes: number;
  critical: number;
  warning: number | null;
  serviceId: string | null;
  channelIds: string[];
  severity: Severity;
  message: string;
}

export interface DsmMonitor extends DsmMonitorInput {
  id: string;
  state: DsmState;
  actedState: Exclude<DsmState, 'no_data'>;
  value: number | null;
  baseline: number | null;
  detail: string | null;
  evaluatedAt: number | null;
  changedAt: number | null;
  createdAt: number;
  target: string;
}

export interface DsmPreview {
  state: DsmState;
  value: number | null;
  baseline: number | null;
  detail: string;
}

export interface KafkaClusterInput {
  name: string;
  /** Comma-separated host:port bootstrap brokers (PLAINTEXT listeners). */
  brokers: string;
  env: string;
  groups: string[];
  /** Empty: every topic the groups commit offsets on. */
  topics: string[];
  intervalSeconds: number;
  enabled: boolean;
}

export interface KafkaCluster extends KafkaClusterInput {
  id: string;
  lastPollAt: number | null;
  lastError: string | null;
  createdAt: number;
}

export interface KafkaPollResult {
  ok: boolean;
  topics: number;
  partitions: number;
  groups: number;
  points: number;
  lag: Array<{ group: string; topic: string; lag: number }>;
  errors: string[];
  durationMs: number;
}

export interface RangeQuery {
  from: number;
  to: number;
  env?: string;
  system?: string;
  service?: string;
  search?: string;
  all?: boolean;
  limit?: number;
}

const enc = encodeURIComponent;
/** Queue topics may contain slashes (RabbitMQ exchange/routing key, SNS): encode each segment. */
export const topicPath = (topic: string) => topic.split('/').map(enc).join('/');

const q = (r: RangeQuery) => ({
  from: Math.round(r.from),
  to: Math.round(r.to),
  env: r.env || undefined,
  system: r.system || undefined,
  service: r.service || undefined,
  search: r.search || undefined,
  all: r.all ? 1 : undefined,
  limit: r.limit,
});

export const dsmApi = {
  filters: (r: RangeQuery) => http.get<DsmFilters>('/data-streams/filters', q(r)),
  map: (r: RangeQuery) => http.get<MapResponse>('/data-streams/map', q(r)),
  pathways: (r: RangeQuery) => http.get<PathwayList>('/data-streams/pathways', q(r)),
  pathway: (hash: string, r: RangeQuery) => http.get<PathwayDetail>(`/data-streams/pathways/${enc(hash)}`, q(r)),
  queues: (r: RangeQuery) => http.get<{ from: number; to: number; queues: QueueSummary[] }>('/data-streams/queues', q(r)),
  queue: (system: string, topic: string, r: RangeQuery) => http.get<QueueDetail>(`/data-streams/queues/${enc(system)}/${topicPath(topic)}`, q(r)),
  service: (service: string, r: RangeQuery) => http.get<ServiceStreams>(`/data-streams/services/${enc(service)}`, q(r)),
  setup: () => http.get<SetupStatus>('/data-streams/setup'),
  monitors: () => http.get<{ monitors: DsmMonitor[] }>('/data-streams/monitors'),
  preview: (body: Partial<DsmMonitorInput> & Pick<DsmMonitorInput, 'rule' | 'critical'>) => http.post<DsmPreview>('/data-streams/monitors/preview', body),
  createMonitor: (body: Partial<DsmMonitorInput> & Pick<DsmMonitorInput, 'name' | 'rule' | 'critical'>) => http.post<DsmMonitor>('/data-streams/monitors', body),
  updateMonitor: (id: string, body: Partial<DsmMonitorInput>) => http.patch<DsmMonitor>(`/data-streams/monitors/${enc(id)}`, body),
  deleteMonitor: (id: string) => http.del<void>(`/data-streams/monitors/${enc(id)}`),
  kafkaClusters: () => http.get<{ clusters: KafkaCluster[] }>('/data-streams/kafka-clusters'),
  createKafkaCluster: (body: Partial<KafkaClusterInput> & Pick<KafkaClusterInput, 'name' | 'brokers'>) => http.post<KafkaCluster>('/data-streams/kafka-clusters', body),
  updateKafkaCluster: (id: string, body: Partial<KafkaClusterInput>) => http.patch<KafkaCluster>(`/data-streams/kafka-clusters/${enc(id)}`, body),
  deleteKafkaCluster: (id: string) => http.del<void>(`/data-streams/kafka-clusters/${enc(id)}`),
  pollKafkaCluster: (id: string) => http.post<{ cluster: KafkaCluster; result: KafkaPollResult }>(`/data-streams/kafka-clusters/${enc(id)}/poll`),
};

const live = { placeholderData: keepPreviousData } as const;
const key = (r: RangeQuery) => [Math.round(r.from), Math.round(r.to), r.env ?? '', r.system ?? '', r.service ?? '', r.search ?? '', r.all ? 1 : 0, r.limit ?? 0];

export const useDsmFilters = (r: RangeQuery) =>
  useQuery({ queryKey: ['dsm', 'filters', Math.round(r.from / 60_000)], queryFn: () => dsmApi.filters(r), staleTime: 60_000, ...live });
export const useDsmMap = (r: RangeQuery) => useQuery({ queryKey: ['dsm', 'map', ...key(r)], queryFn: () => dsmApi.map(r), ...live });
export const useDsmPathways = (r: RangeQuery) => useQuery({ queryKey: ['dsm', 'pathways', ...key(r)], queryFn: () => dsmApi.pathways(r), ...live });
export const useDsmPathway = (hash: string, r: RangeQuery) =>
  useQuery({ queryKey: ['dsm', 'pathway', hash, ...key(r)], queryFn: () => dsmApi.pathway(hash, r), retry: false, ...live });
export const useDsmQueues = (r: RangeQuery) => useQuery({ queryKey: ['dsm', 'queues', ...key(r)], queryFn: () => dsmApi.queues(r), ...live });
export const useDsmQueue = (system: string, topic: string, r: RangeQuery) =>
  useQuery({ queryKey: ['dsm', 'queue', system, topic, ...key(r)], queryFn: () => dsmApi.queue(system, topic, r), retry: false, ...live });
export const useDsmService = (service: string, r: RangeQuery) =>
  useQuery({ queryKey: ['dsm', 'service', service, ...key(r)], queryFn: () => dsmApi.service(service, r), enabled: Boolean(service), ...live });
export const useDsmSetup = () => useQuery({ queryKey: ['dsm', 'setup'], queryFn: dsmApi.setup, refetchInterval: 30_000 });
export const useDsmMonitors = () => useQuery({ queryKey: ['dsm', 'monitors'], queryFn: dsmApi.monitors, refetchInterval: 30_000 });
export const useDsmKafkaClusters = () => useQuery({ queryKey: ['dsm', 'kafka-clusters'], queryFn: dsmApi.kafkaClusters, refetchInterval: 30_000 });
