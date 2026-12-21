// Metric names and tag keys rightsizing reads, per naming scheme: OpenTelemetry (kubeletstats and
// k8scluster receivers), Datadog (kubernetes.*) and cAdvisor / kube-state-metrics (Prometheus).
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { WorkloadKind } from '../../shared/optimization';
import { MAX_RETURNED_SERIES } from '../../shared/metrics';
import { queryMetricSeries } from '../metrics/query';

export type SchemeName = 'otel' | 'datadog' | 'cadvisor';

export interface SchemeMetric {
  name: string;
  /** Multiplier to cores or bytes (Datadog CPU is in nanocores). */
  scale: number;
  /** Cumulative counter of seconds or events: read with `.as_rate()` (cores) or as increments. */
  counter?: boolean;
  /** Extra tag filter, e.g. `resource:cpu` for kube-state-metrics. */
  filter?: string;
}

export interface MetricScheme {
  name: SchemeName;
  tags: {
    cluster: string[];
    namespace: string[];
    pod: string[];
    container: string[];
    node: string[];
    /** Tag naming the owning workload per kind; none for cAdvisor (derived from the pod name). */
    workload: Array<[WorkloadKind, string]>;
  };
  cpu: SchemeMetric[];
  memory: SchemeMetric[];
  cpuRequest: SchemeMetric[];
  memoryRequest: SchemeMetric[];
  cpuLimit: SchemeMetric[];
  memoryLimit: SchemeMetric[];
  /** Cumulative restart counters per container. */
  restarts: SchemeMetric[];
  /** CFS throttled periods and all periods (share = throttled / periods). */
  throttling: { throttled: SchemeMetric; periods: SchemeMetric } | null;
  /** Last termination reason gauge filtered to OOM kills (1 while the last exit was an OOM kill). */
  oomReason: SchemeMetric | null;
  nodeCpu: SchemeMetric[];
  nodeMemory: SchemeMetric[];
}

export const SCHEMES: MetricScheme[] = [
  {
    name: 'datadog',
    tags: {
      cluster: ['kube_cluster_name'],
      namespace: ['kube_namespace'],
      pod: ['pod_name'],
      container: ['kube_container_name', 'container_name'],
      node: ['kube_node', 'host'],
      workload: [
        ['Deployment', 'kube_deployment'],
        ['StatefulSet', 'kube_stateful_set'],
        ['DaemonSet', 'kube_daemon_set'],
        ['CronJob', 'kube_cronjob'],
        ['Job', 'kube_job'],
        ['ReplicaSet', 'kube_replica_set'],
      ],
    },
    cpu: [{ name: 'kubernetes.cpu.usage.total', scale: 1e-9 }],
    memory: [{ name: 'kubernetes.memory.working_set', scale: 1 }, { name: 'kubernetes.memory.usage', scale: 1 }],
    cpuRequest: [{ name: 'kubernetes.cpu.requests', scale: 1 }],
    memoryRequest: [{ name: 'kubernetes.memory.requests', scale: 1 }],
    cpuLimit: [{ name: 'kubernetes.cpu.limits', scale: 1 }],
    memoryLimit: [{ name: 'kubernetes.memory.limits', scale: 1 }],
    restarts: [{ name: 'kubernetes.containers.restarts', scale: 1 }],
    throttling: { throttled: { name: 'kubernetes.cpu.cfs.throttled.periods', scale: 1 }, periods: { name: 'kubernetes.cpu.cfs.periods', scale: 1 } },
    oomReason: { name: 'kubernetes.containers.last_state.terminated', scale: 1, filter: 'reason:oomkilled' },
    nodeCpu: [],
    nodeMemory: [],
  },
  {
    name: 'otel',
    tags: {
      cluster: ['k8s.cluster.name'],
      namespace: ['k8s.namespace.name'],
      pod: ['k8s.pod.name'],
      container: ['k8s.container.name', 'container.name'],
      node: ['k8s.node.name', 'host.name', 'host'],
      workload: [
        ['Deployment', 'k8s.deployment.name'],
        ['StatefulSet', 'k8s.statefulset.name'],
        ['DaemonSet', 'k8s.daemonset.name'],
        ['CronJob', 'k8s.cronjob.name'],
        ['Job', 'k8s.job.name'],
        ['ReplicaSet', 'k8s.replicaset.name'],
      ],
    },
    cpu: [
      { name: 'container.cpu.usage', scale: 1 },
      { name: 'k8s.container.cpu.usage', scale: 1 },
      { name: 'container.cpu.utilization', scale: 1 },
      { name: 'container.cpu.time', scale: 1, counter: true },
    ],
    memory: [{ name: 'container.memory.working_set', scale: 1 }, { name: 'container.memory.usage', scale: 1 }],
    cpuRequest: [{ name: 'k8s.container.cpu_request', scale: 1 }],
    memoryRequest: [{ name: 'k8s.container.memory_request', scale: 1 }],
    cpuLimit: [{ name: 'k8s.container.cpu_limit', scale: 1 }],
    memoryLimit: [{ name: 'k8s.container.memory_limit', scale: 1 }],
    restarts: [{ name: 'k8s.container.restarts', scale: 1 }],
    throttling: null,
    oomReason: null,
    nodeCpu: [{ name: 'k8s.node.cpu.usage', scale: 1 }, { name: 'k8s.node.cpu.utilization', scale: 1 }],
    nodeMemory: [{ name: 'k8s.node.memory.working_set', scale: 1 }],
  },
  {
    name: 'cadvisor',
    tags: {
      cluster: ['cluster', 'cluster_name'],
      namespace: ['namespace'],
      pod: ['pod'],
      container: ['container'],
      node: ['node', 'instance'],
      workload: [],
    },
    cpu: [{ name: 'container_cpu_usage_seconds_total', scale: 1, counter: true }],
    memory: [{ name: 'container_memory_working_set_bytes', scale: 1 }],
    cpuRequest: [{ name: 'kube_pod_container_resource_requests', scale: 1, filter: 'resource:cpu' }],
    memoryRequest: [{ name: 'kube_pod_container_resource_requests', scale: 1, filter: 'resource:memory' }],
    cpuLimit: [{ name: 'kube_pod_container_resource_limits', scale: 1, filter: 'resource:cpu' }],
    memoryLimit: [{ name: 'kube_pod_container_resource_limits', scale: 1, filter: 'resource:memory' }],
    restarts: [{ name: 'kube_pod_container_status_restarts_total', scale: 1 }],
    throttling: {
      throttled: { name: 'container_cpu_cfs_throttled_periods_total', scale: 1, counter: true },
      periods: { name: 'container_cpu_cfs_periods_total', scale: 1, counter: true },
    },
    oomReason: { name: 'kube_pod_container_status_last_terminated_reason', scale: 1, filter: 'reason:OOMKilled' },
    nodeCpu: [],
    nodeMemory: [],
  },
];

export const schemeByName = (name: string) => SCHEMES.find((s) => s.name === name) ?? null;

/** First non-empty value among `keys`. */
export function tagOf(tags: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const k of keys) {
    const v = tags[k];
    if (typeof v === 'string' && v && v !== 'N/A') return v;
  }
  return null;
}

/** Workload of a pod name: strips the ReplicaSet hash and pod suffix, or a StatefulSet ordinal. */
export function workloadFromPod(pod: string): { kind: WorkloadKind; name: string } {
  const rs = /^(.+)-[a-z0-9]{6,10}-[a-z0-9]{5}$/.exec(pod);
  if (rs) return { kind: 'Deployment', name: rs[1]! };
  const job = /^(.+)-\d{8,10}-[a-z0-9]{5}$/.exec(pod);
  if (job) return { kind: 'CronJob', name: job[1]! };
  const sts = /^(.+)-\d+$/.exec(pod);
  if (sts) return { kind: 'StatefulSet', name: sts[1]! };
  const ds = /^(.+)-[a-z0-9]{5}$/.exec(pod);
  if (ds) return { kind: 'DaemonSet', name: ds[1]! };
  return { kind: 'Pod', name: pod };
}

/** The workload a series belongs to, from its workload tags (or its pod name for cAdvisor). */
export function workloadOfTags(scheme: MetricScheme, tags: Record<string, unknown>): { kind: WorkloadKind; name: string } | null {
  // A CronJob's pods also carry the Job tag, and a Deployment's the ReplicaSet tag; the owner wins.
  for (const [kind, key] of scheme.tags.workload) {
    const v = tagOf(tags, [key]);
    if (v) return { kind, name: v };
  }
  if (!scheme.tags.workload.length) {
    const pod = tagOf(tags, scheme.tags.pod);
    return pod ? workloadFromPod(pod) : null;
  }
  return null;
}

/** A tag value for the metric filter syntax, quoted when it has spaces, commas, braces or quotes. */
const tagValue = (v: string) => (/^[^\s,{}()"'\\]+$/.test(v) ? v : `"${v.replace(/["\\]/g, (c) => `\\${c}`)}"`);

/** `{key:value,...}` filter text for the metric query language (globs in values stay globs). */
export function filterText(parts: Array<[string, string] | string>): string {
  const out = parts.map((p) => (typeof p === 'string' ? p : `${p[0]}:${tagValue(p[1])}`));
  return `{${out.length ? out.join(',') : '*'}}`;
}

export interface GroupSeries {
  group: Record<string, string>;
  points: Array<[number, number | null]>;
}

/** Runs one metric expression; failures become a warning and no series. */
export async function metricSeries(
  ctx: Ctx,
  expr: string,
  range: { from: number; to: number; step: number },
  warnings: string[],
): Promise<{ series: GroupSeries[]; step: number; truncated: boolean }> {
  try {
    const res = await queryMetricSeries(ctx, { query: expr, from: range.from, to: range.to, step: range.step, maxSeries: MAX_RETURNED_SERIES });
    return {
      series: res.series.map((s) => ({ group: s.group, points: s.points as Array<[number, number | null]> })),
      step: res.step,
      truncated: res.series.length >= MAX_RETURNED_SERIES,
    };
  } catch (err) {
    warnings.push(`${expr}: ${errorMessage(err)}`);
    return { series: [], step: range.step, truncated: false };
  }
}

export interface ExprOptions {
  /** Space aggregation (default avg for gauges, sum for counters). */
  agg?: 'avg' | 'max' | 'sum' | 'min' | 'count';
  /** Time aggregation inside each step for gauges. */
  rollup?: 'max' | 'avg' | 'sum' | 'min';
  /** Counters (stored as deltas): per-second rate instead of the count per step. */
  rate?: boolean;
}

/** Metric expression for one scheme metric, with its own filter (`resource:cpu`) added. */
export function metricExpr(m: SchemeMetric, filter: Array<[string, string] | string>, by: string[], opts: ExprOptions = {}): string {
  const f = filterText(m.filter ? [...filter, m.filter] : filter);
  let s = `${opts.agg ?? (m.counter ? 'sum' : 'avg')}:${m.name}${f}`;
  if (by.length) s += ` by {${[...new Set(by)].join(',')}}`;
  if (m.counter) {
    if (opts.rate) s += '.as_rate()';
  } else if (opts.rollup) s += `.rollup(${opts.rollup})`;
  return s;
}
