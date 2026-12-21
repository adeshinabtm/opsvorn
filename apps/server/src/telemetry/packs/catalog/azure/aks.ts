import { board, cloudGuide, definePack, dist, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{resource_group:$resource_group,name:$cluster}';
const BY = 'by {name}';
const M = 'azure.containerservice_managedclusters';

export default definePack({
  id: 'azure-aks',
  name: 'Azure Kubernetes Service',
  version: '1.0.0',
  category: 'azure',
  description: 'Node CPU, memory and disk, ready and unschedulable pods, allocatable capacity and API server load for AKS clusters, plus control plane and container logs.',
  overview: `The managed side of every AKS cluster: node CPU, working set and RSS memory, node disk use, network traffic, ready pods, pods the cluster autoscaler cannot place, allocatable CPU and memory, and in-flight API server requests.

Stream the control plane diagnostic logs and the Container Insights rows to Opsvorn and they arrive with source azure.containerservice: API server, audit, scheduler and autoscaler logs, and container output with the container name as service. For per-pod metrics, also install the Kubernetes pack on the cluster.`,
  logo: { monogram: 'AKS', color: '#326CE5' },
  keywords: ['azure', 'microsoft', 'aks', 'kubernetes', 'k8s', 'containers', 'cluster', 'azure monitor'],
  links: [
    { label: 'Supported metrics for AKS', url: 'https://learn.microsoft.com/azure/azure-monitor/reference/supported-metrics/microsoft-containerservice-managedclusters-metrics' },
    { label: 'AKS resource logs', url: 'https://learn.microsoft.com/azure/aks/monitor-aks-reference' },
  ],
  metrics: [
    dist(`${M}.node_cpu_usage_percentage`, 'percent', 'Node CPU use, against the allocatable CPU.', undefined, true),
    dist(`${M}.node_memory_working_set_percentage`, 'percent', 'Node working-set memory, against the allocatable memory.'),
    dist(`${M}.node_memory_rss_percentage`, 'percent', 'Node RSS memory, against the allocatable memory.'),
    dist(`${M}.node_disk_usage_percentage`, 'percent', 'Disk space used on the nodes.'),
    dist(`${M}.node_network_in_bytes`, 'byte', 'Network bytes received by the nodes.'),
    dist(`${M}.node_network_out_bytes`, 'byte', 'Network bytes sent by the nodes.'),
    dist(`${M}.kube_pod_status_ready`, 'pod', 'Pods in the Ready state.'),
    dist(`${M}.cluster_autoscaler_unschedulable_pods_count`, 'pod', 'Pods the cluster autoscaler cannot schedule.'),
    dist(`${M}.kube_node_status_allocatable_cpu_cores`, 'core', 'CPU cores the nodes can give to pods.'),
    dist(`${M}.kube_node_status_allocatable_memory_bytes`, 'byte', 'Memory the nodes can give to pods.'),
    dist(`${M}.apiserver_current_inflight_requests`, 'request', 'Requests the API server is working on.'),
  ],
  sources: [
    cloudGuide({
      provider: 'azure',
      service: 'AKS',
      namespace: 'Microsoft.ContainerService/managedClusters',
      extra: 'Add a diagnostic setting on the cluster that streams kube-apiserver, kube-audit-admin, kube-scheduler and cluster-autoscaler to the Opsvorn Event Hub, and export ContainerLogV2 from Container Insights. Logs arrive with source azure.containerservice.',
    }),
  ],
  dashboards: [
    board({
      title: 'Azure Kubernetes Service overview',
      description: 'Nodes, pods, capacity and control plane load of AKS clusters.',
      vars: ['resource_group', { name: 'cluster', tag: 'name' }],
      varMetric: `${M}.node_cpu_usage_percentage`,
      rows: [
        row(
          3,
          qv('Node CPU', `avg:${M}.node_cpu_usage_percentage${F}`, { unit: 'percent', warn: 70, crit: 90, sparkline: true }),
          qv('Node memory (working set)', `avg:${M}.node_memory_working_set_percentage${F}`, { unit: 'percent', warn: 80, crit: 90, sparkline: true }),
          qv('Unschedulable pods', `max:${M}.cluster_autoscaler_unschedulable_pods_count${F}`, { reducer: 'last', precision: 0, warn: 1, crit: 10 }),
          qv('Fullest node disk', `max:${M}.node_disk_usage_percentage${F}`, { reducer: 'last', unit: 'percent', warn: 80, crit: 90 }),
        ),
        row(
          5,
          ts('Node CPU by cluster', `avg:${M}.node_cpu_usage_percentage${F} ${BY}`, { unit: 'percent', markers: [{ value: 90, label: 'hot', color: 'red' }] }),
          ts('Node memory by cluster', [`avg:${M}.node_memory_working_set_percentage${F} ${BY}`], { unit: 'percent' }),
        ),
        row(
          5,
          ts('Ready pods', `avg:${M}.kube_pod_status_ready${F} ${BY}`, { w: 4 }),
          ts('Unschedulable pods', `max:${M}.cluster_autoscaler_unschedulable_pods_count${F} ${BY}`, { display: 'bars', w: 4 }),
          ts('Node disk usage', `max:${M}.node_disk_usage_percentage${F} ${BY}`, { unit: 'percent', w: 4 }),
        ),
        row(
          5,
          ts('Node network', [`avg:${M}.node_network_in_bytes${F}`, `avg:${M}.node_network_out_bytes${F}`], { unit: 'byte', w: 4 }),
          ts('Allocatable CPU cores', `avg:${M}.kube_node_status_allocatable_cpu_cores${F} ${BY}`, { unit: 'core', w: 4 }),
          ts('API server in-flight requests', `avg:${M}.apiserver_current_inflight_requests${F} ${BY}`, { w: 4 }),
        ),
        row(
          5,
          top('Busiest clusters', `avg:${M}.node_cpu_usage_percentage${F} ${BY}`, { unit: 'percent' }),
          top('Most memory pressure', `avg:${M}.node_memory_working_set_percentage${F} ${BY}`, { unit: 'percent' }),
          monitorSummary('azure-aks', { w: 4 }),
        ),
        row(6, logStream('source:azure.containerservice', { title: 'Control plane and container logs', columns: ['host', 'service'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('node-cpu', 'AKS node CPU is high', `avg:${M}.node_cpu_usage_percentage{*} ${BY}`, {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average node CPU over 15 minutes, per cluster.',
      message: msg('Nodes of AKS cluster {{group.name}} have averaged {{value}}% CPU for 15 minutes.', 'Check the busiest pods and their CPU limits, and add nodes or turn on the cluster autoscaler.'),
    }),
    metricMonitor('node-memory', 'AKS node memory is high', `avg:${M}.node_memory_working_set_percentage{*} ${BY}`, {
      critical: 95,
      warning: 85,
      window: 900,
      multiAlert: true,
      description: 'Working-set memory against the allocatable memory. Nodes under memory pressure evict pods.',
      message: msg('Nodes of AKS cluster {{group.name}} use {{value}}% of their allocatable memory.', 'Set memory requests and limits on the heaviest pods, and add nodes or move to a larger VM size.'),
    }),
    metricMonitor('unschedulable-pods', 'AKS has unschedulable pods', `max:${M}.cluster_autoscaler_unschedulable_pods_count{*} ${BY}`, {
      critical: 10,
      warning: 1,
      window: 900,
      aggregation: 'min',
      severity: 'high',
      recommended: false,
      multiAlert: true,
      description: 'The cluster autoscaler has had pods it cannot place for 15 minutes.',
      message: msg('AKS cluster {{group.name}} has had {{value}} unschedulable pods for 15 minutes.', 'The node pools may be at their maximum count, or the pods ask for more CPU or memory than any node offers.'),
    }),
    metricMonitor('node-disk', 'AKS node disk is filling up', `max:${M}.node_disk_usage_percentage{*} ${BY}`, {
      critical: 90,
      warning: 80,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Node disk use. Kubelet starts evicting pods and garbage-collecting images when the disk fills.',
      message: msg('Node disks of AKS cluster {{group.name}} are {{value}}% full.', 'Clean up large emptyDir volumes and logs, or move to a larger OS disk.'),
    }),
  ],
  detection: {
    cloud: 'azure',
    metricPrefixes: { datadog: ['azure.containerservice_managedclusters.'] },
    logSources: ['azure.containerservice'],
  },
});
