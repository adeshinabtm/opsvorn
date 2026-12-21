import { board, cloudGuide, count, definePack, formulaMonitor, gauge, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{cluster_name:$cluster,namespace_name:$namespace}';
const N = '{cluster_name:$cluster}';
const POD = 'by {cluster_name,namespace_name,pod_name}';
const M = 'gcp.gke';

export default definePack({
  id: 'gcp-gke',
  name: 'Google Kubernetes Engine',
  version: '1.0.0',
  category: 'gcp',
  description: 'Node allocatable CPU and memory, container usage against limits, restarts and pod network for GKE clusters.',
  overview: `GKE system metrics from Cloud Monitoring, with nothing to deploy in the cluster: node CPU and memory against what is allocatable, container CPU and memory against their limits, CPU cores and memory per namespace, container restarts and pod network traffic.

Containers close to their memory limit get OOM-killed, so that monitor is on by default next to the crash-loop one. Install the Kubernetes pack as well for object state (deployments, replicas, pending pods) from kube-state-metrics.`,
  logo: { monogram: 'GKE', color: '#4285F4' },
  keywords: ['gcp', 'google cloud', 'gke', 'kubernetes', 'k8s', 'container', 'pod', 'node', 'cloud monitoring'],
  links: [{ label: 'GKE system metrics', url: 'https://cloud.google.com/monitoring/api/metrics_kubernetes' }],
  metrics: [
    gauge(`${M}.container.cpu.limit_utilization`, 'fraction', 'CPU used by the container as a share of its limit.', undefined, true),
    gauge(`${M}.container.memory.limit_utilization`, 'fraction', 'Memory used by the container as a share of its limit.'),
    gauge(`${M}.container.memory.used_bytes`, 'byte', 'Memory used by the container.'),
    count(`${M}.container.cpu.core_usage_time`, 'second', 'CPU time used by the container (per second: cores).'),
    count(`${M}.container.restart_count`, 'restart', 'Container restarts.'),
    gauge(`${M}.node.cpu.allocatable_utilization`, 'fraction', 'CPU used on the node as a share of its allocatable CPU.'),
    gauge(`${M}.node.memory.allocatable_utilization`, 'fraction', 'Memory used on the node as a share of its allocatable memory.'),
    count(`${M}.pod.network.received_bytes_count`, 'byte', 'Bytes received by the pod.'),
  ],
  sources: [
    cloudGuide({
      provider: 'gcp',
      service: 'GKE',
      namespace: 'kubernetes.io',
      extra: 'GKE sends system metrics and container logs to Cloud Monitoring and Cloud Logging by default. Route the logs to the Pub/Sub log sink; container logs arrive with source gcp.k8s_container, the node as host and the app label as service.',
    }),
  ],
  dashboards: [
    board({
      title: 'Google Kubernetes Engine overview',
      description: 'Nodes, containers, limits and restarts for GKE clusters.',
      vars: [{ name: 'cluster', tag: 'cluster_name' }, { name: 'namespace', tag: 'namespace_name' }],
      varMetric: `${M}.container.cpu.limit_utilization`,
      rows: [
        row(
          3,
          qv('Average node CPU', `avg:${M}.node.cpu.allocatable_utilization${N}`, { unit: 'fraction', warn: 0.8, crit: 0.9, sparkline: true }),
          qv('Average node memory', `avg:${M}.node.memory.allocatable_utilization${N}`, { unit: 'fraction', warn: 0.8, crit: 0.9, sparkline: true }),
          qv('CPU cores in use', `sum:${M}.container.cpu.core_usage_time${F}.as_rate()`, { unit: 'core', precision: 2 }),
          qv('Container restarts', `sum:${M}.container.restart_count${F}`, { reducer: 'sum', precision: 0, warn: 1, crit: 10 }),
        ),
        row(
          5,
          ts('Node CPU (of allocatable)', `avg:${M}.node.cpu.allocatable_utilization${N} by {node_name}`, { unit: 'fraction' }),
          ts('Node memory (of allocatable)', `avg:${M}.node.memory.allocatable_utilization${N} by {node_name}`, { unit: 'fraction' }),
        ),
        row(
          5,
          ts('CPU cores by namespace', `sum:${M}.container.cpu.core_usage_time${F} by {namespace_name}.as_rate()`, { unit: 'core', w: 4 }),
          ts('Memory by namespace', `sum:${M}.container.memory.used_bytes${F} by {namespace_name}`, { unit: 'byte', w: 4 }),
          ts('Restarts by namespace', `sum:${M}.container.restart_count${F} by {namespace_name}`, { display: 'bars', w: 4 }),
        ),
        row(
          5,
          top('Closest to the CPU limit', `max:${M}.container.cpu.limit_utilization${F} by {namespace_name,pod_name,container_name}`, { unit: 'fraction' }),
          top('Closest to the memory limit', `max:${M}.container.memory.limit_utilization${F} by {namespace_name,pod_name,container_name}`, { unit: 'fraction' }),
          top('Most restarted pods', `sum:${M}.container.restart_count${F} by {namespace_name,pod_name}`, { reducer: 'sum' }),
        ),
        row(
          5,
          ts('Pod network in by namespace', `sum:${M}.pod.network.received_bytes_count${F} by {namespace_name}.as_rate()`, { unit: 'byte/second' }),
          monitorSummary('gcp-gke'),
        ),
        row(6, logStream('source:gcp.k8s_container', { title: 'Container logs', columns: ['service', 'host'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('restarts', 'GKE containers keep restarting', `sum:${M}.container.restart_count{*} ${POD}`, {
      critical: 5,
      warning: 2,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      description: 'Container restarts in the pod over 15 minutes: a crash loop.',
      message: msg('Pod {{group.pod_name}} in {{group.namespace_name}} restarted {{value}} times in 15 minutes.', 'Read the logs of the previous container and its last state (OOMKilled, Error) with kubectl describe.'),
    }),
    formulaMonitor('memory-limit', 'GKE container is close to its memory limit', [`max:${M}.container.memory.limit_utilization{*} ${POD}`], 'a * 100', {
      critical: 95,
      warning: 90,
      window: 600,
      multiAlert: true,
      description: 'Memory used against the container limit. The kernel kills the container at 100%.',
      message: msg('A container in pod {{group.pod_name}} ({{group.namespace_name}}) is at {{value}}% of its memory limit.', 'Raise the memory limit or find the leak before the container is OOM-killed.'),
    }),
    formulaMonitor('node-cpu', 'GKE node CPU is high', [`avg:${M}.node.cpu.allocatable_utilization{*} by {cluster_name,node_name}`], 'a * 100', {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'CPU used against the allocatable CPU of the node over 15 minutes.',
      message: msg('Node {{group.node_name}} in {{group.cluster_name}} has averaged {{value}}% of its allocatable CPU.', 'Check the busiest pods on the node, their CPU requests and the cluster autoscaler.'),
    }),
    formulaMonitor('node-memory', 'GKE node memory is high', [`avg:${M}.node.memory.allocatable_utilization{*} by {cluster_name,node_name}`], 'a * 100', {
      critical: 95,
      warning: 90,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Memory used against the allocatable memory of the node. The kubelet evicts pods under memory pressure.',
      message: msg('Node {{group.node_name}} in {{group.cluster_name}} uses {{value}}% of its allocatable memory.', 'Set memory requests that match usage, or add nodes.'),
    }),
  ],
  detection: {
    cloud: 'gcp',
    metricPrefixes: { datadog: ['gcp.gke.'] },
    logSources: ['gcp.k8s_container', 'gcp.k8s_node', 'gcp.k8s_cluster'],
  },
});
