import { board, cloudGuide, definePack, dist, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{region:$region,clustername:$cluster}';
const CI = 'aws.containerinsights';

export default definePack({
  id: 'aws-eks',
  name: 'Amazon EKS',
  version: '1.0.0',
  category: 'aws',
  description: 'Node and pod CPU and memory, node counts and failures, pods per node, restarts and filesystem usage for EKS clusters.',
  overview: `Cluster health from Container Insights: node CPU, memory and filesystem utilization, nodes and failed nodes per cluster, running pods per node, and the busiest and most restarted pods.

Install the Kubernetes pack as well for the full in-cluster view from kube-state-metrics and the kubelet.`,
  logo: { monogram: 'EKS', color: '#ED7100' },
  keywords: ['aws', 'amazon', 'eks', 'kubernetes', 'k8s', 'container insights', 'node', 'pod', 'cloudwatch'],
  links: [{ label: 'Container Insights for EKS', url: 'https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Container-Insights-metrics-EKS.html' }],
  metrics: [
    dist(`${CI}.node_cpu_utilization`, 'percent', 'CPU used on the node as a share of its capacity.', undefined, true),
    dist(`${CI}.node_memory_utilization`, 'percent', 'Memory used on the node as a share of its capacity.'),
    dist(`${CI}.node_filesystem_utilization`, 'percent', 'Filesystem used on the node.'),
    dist(`${CI}.node_number_of_running_pods`, 'pod', 'Pods running on the node.'),
    dist(`${CI}.cluster_node_count`, 'node', 'Nodes in the cluster.'),
    dist(`${CI}.cluster_failed_node_count`, 'node', 'Nodes failing their health checks.'),
    dist(`${CI}.pod_cpu_utilization`, 'percent', 'CPU used by the pod as a share of node capacity.'),
    dist(`${CI}.pod_memory_utilization`, 'percent', 'Memory used by the pod as a share of node capacity.'),
    dist(`${CI}.pod_number_of_container_restarts`, 'restart', 'Container restarts in the pod.'),
  ],
  sources: [
    cloudGuide({
      provider: 'aws',
      service: 'EKS',
      namespace: 'ContainerInsights',
      extra: 'Install the Amazon CloudWatch Observability add-on on the cluster to publish Container Insights metrics. Send container logs with Fluent Bit to a log group subscribed to Opsvorn; they arrive with source eks.',
    }),
  ],
  dashboards: [
    board({
      title: 'Amazon EKS overview',
      description: 'Nodes, pods and restarts for EKS clusters.',
      vars: ['region', { name: 'cluster', tag: 'clustername' }],
      varMetric: `${CI}.node_cpu_utilization`,
      rows: [
        row(
          3,
          qv('Average node CPU', `avg:${CI}.node_cpu_utilization${F}`, { unit: 'percent', warn: 80, crit: 90, sparkline: true }),
          qv('Average node memory', `avg:${CI}.node_memory_utilization${F}`, { unit: 'percent', warn: 80, crit: 90, sparkline: true }),
          qv('Failed nodes', `max:${CI}.cluster_failed_node_count${F}`, { reducer: 'last', precision: 0, crit: 1 }),
          qv('Most restarts in one pod', `max:${CI}.pod_number_of_container_restarts${F}`, { reducer: 'max', precision: 0, warn: 3, crit: 10 }),
        ),
        row(
          5,
          ts('Node CPU', `avg:${CI}.node_cpu_utilization${F} by {nodename}`, { unit: 'percent' }),
          ts('Node memory', `avg:${CI}.node_memory_utilization${F} by {nodename}`, { unit: 'percent' }),
        ),
        row(
          5,
          ts('Nodes and failed nodes', [`max:${CI}.cluster_node_count${F} by {clustername}`, `max:${CI}.cluster_failed_node_count${F} by {clustername}`], { unit: 'node', w: 4 }),
          ts('Running pods per node', `max:${CI}.node_number_of_running_pods${F} by {nodename}`, { unit: 'pod', w: 4 }),
          ts('Node filesystem', `max:${CI}.node_filesystem_utilization${F} by {nodename}`, { unit: 'percent', w: 4, markers: [{ value: 90, label: 'full', color: 'red' }] }),
        ),
        row(
          5,
          top('Busiest pods (CPU)', `avg:${CI}.pod_cpu_utilization${F} by {namespace,podname}`, { unit: 'percent' }),
          top('Most restarted pods', `max:${CI}.pod_number_of_container_restarts${F} by {namespace,podname}`, { reducer: 'max' }),
          monitorSummary('aws-eks', { w: 4 }),
        ),
        row(6, logStream('source:eks', { title: 'Container logs', columns: ['service', 'host'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('failed-nodes', 'EKS cluster has failed nodes', `max:${CI}.cluster_failed_node_count{*} by {clustername}`, {
      critical: 0,
      window: 600,
      aggregation: 'min',
      severity: 'high',
      multiAlert: true,
      description: 'At least one node failed its health checks for 10 minutes.',
      message: msg('{{value}} nodes in EKS cluster {{group.clustername}} are failing.', 'Describe the nodes for their conditions (disk, memory or PID pressure, NotReady) and replace them through the node group.'),
    }),
    metricMonitor('node-cpu', 'EKS node CPU is high', `avg:${CI}.node_cpu_utilization{*} by {clustername,nodename}`, {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average node CPU over 15 minutes.',
      message: msg('Node {{group.nodename}} in {{group.clustername}} has averaged {{value}}% CPU.', 'Check the busiest pods on the node and the cluster autoscaler.'),
    }),
    metricMonitor('node-memory', 'EKS node memory is high', `avg:${CI}.node_memory_utilization{*} by {clustername,nodename}`, {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average node memory over 15 minutes. The kubelet evicts pods under memory pressure.',
      message: msg('Node {{group.nodename}} in {{group.clustername}} uses {{value}}% of its memory.', 'Set memory requests and limits that match usage, or add nodes.'),
    }),
    metricMonitor('restarts', 'EKS containers keep restarting', `monotonic_diff(max:${CI}.pod_number_of_container_restarts{*} by {namespace,podname})`, {
      critical: 5,
      warning: 2,
      window: 900,
      aggregation: 'sum',
      recommended: false,
      multiAlert: true,
      description: 'Container restarts in the pod over the last 15 minutes: a crash loop.',
      message: msg('Pod {{group.podname}} in {{group.namespace}} restarted {{value}} times in 15 minutes.', 'Read the logs of the previous container and its last state (OOMKilled, Error) with kubectl describe.'),
    }),
    metricMonitor('node-disk', 'EKS node filesystem is filling up', `max:${CI}.node_filesystem_utilization{*} by {clustername,nodename}`, {
      critical: 90,
      warning: 80,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Node filesystem usage over 15 minutes. The kubelet evicts pods under disk pressure.',
      message: msg('Node {{group.nodename}} in {{group.clustername}} has used {{value}}% of its filesystem.', 'Prune unused images and large container logs, or grow the node volume.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: [`${CI}.`] },
    logSources: ['eks'],
  },
});
