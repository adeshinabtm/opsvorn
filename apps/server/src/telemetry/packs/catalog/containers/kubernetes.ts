import { board, ctr, ddGuide, definePack, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, table, top, ts } from '../../build';

const K = '{kube_cluster_name:$cluster,kube_namespace:$namespace}';

export default definePack({
  id: 'kubernetes',
  name: 'Kubernetes',
  version: '1.0.0',
  category: 'containers',
  description: 'Pod CPU and memory against limits, container restarts and OOM kills, deployment replica availability and kubelet events for every cluster and namespace.',
  overview: `Cluster health from two angles: resource usage per container (kubelet / cAdvisor) and desired versus available state (kube-state-metrics). See CPU and memory per deployment, memory against limits before the OOM killer fires, restart loops, deployments missing replicas and the kubelet's own events (OOMKilled, CrashLoopBackOff, image pulls).

Works with the Datadog Agent (kubelet and kubernetes_state_core checks), the OpenTelemetry Collector (kubeletstats and k8s_cluster receivers) or Prometheus scraping cAdvisor and kube-state-metrics. Tags follow the Datadog convention (kube_cluster_name, kube_namespace, kube_deployment, pod_name) and are mapped to k8s.* resource attributes and Prometheus labels.`,
  logo: { monogram: 'K8s', color: '#326CE5' },
  keywords: ['kubernetes', 'k8s', 'kubelet', 'kube-state-metrics', 'pods', 'deployments', 'cncf', 'oomkilled', 'crashloopbackoff'],
  links: [
    { label: 'kube-state-metrics', url: 'https://github.com/kubernetes/kube-state-metrics' },
    { label: 'kubeletstats receiver', url: 'https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/receiver/kubeletstatsreceiver' },
  ],
  tagMap: {
    otel: { kube_cluster_name: 'k8s.cluster.name', kube_namespace: 'k8s.namespace.name', kube_deployment: 'k8s.deployment.name', pod_name: 'k8s.pod.name', kube_container_name: 'k8s.container.name' },
    prometheus: { kube_cluster_name: 'cluster', kube_namespace: 'namespace', kube_deployment: 'deployment', pod_name: 'pod', kube_container_name: 'container' },
  },
  metrics: [
    rate('kubernetes.cpu.usage.total', 'nanocore', 'CPU used per container, in nanocores.', { otel: gg('container.cpu.usage', undefined, 1e9), prometheus: ctr('container_cpu_usage_seconds_total', undefined, 1e9) }, true),
    gauge('kubernetes.memory.usage', 'byte', 'Memory used per container (working set).', { otel: 'container.memory.working_set', prometheus: 'container_memory_working_set_bytes' }, true),
    gauge('kubernetes.memory.limits', 'byte', 'Memory limit per container.', { otel: 'k8s.container.memory_limit', prometheus: gg('kube_pod_container_resource_limits', 'resource:memory') }),
    gauge('kubernetes.containers.restarts', 'restart', 'Container restarts since the pod started.', { otel: 'k8s.container.restarts' }),
    gauge('kubernetes_state.deployment.replicas_desired', 'pod', 'Replicas a deployment asks for.', { otel: 'k8s.deployment.desired', prometheus: 'kube_deployment_spec_replicas' }, true),
    gauge('kubernetes_state.deployment.replicas_available', 'pod', 'Replicas available to serve.', { otel: 'k8s.deployment.available', prometheus: 'kube_deployment_status_replicas_available' }),
    gauge('kubernetes_state.deployment.replicas_unavailable', 'pod', 'Replicas missing.', { prometheus: 'kube_deployment_status_replicas_unavailable' }),
    gauge('kubernetes_state.container.status_report.count.waiting', 'container', 'Containers waiting, by reason (CrashLoopBackOff, ImagePullBackOff…).', { prometheus: 'kube_pod_container_status_waiting_reason' }),
    rate('kubernetes.network.rx_bytes', 'byte/second', 'Bytes received per pod.', { otel: ctr('k8s.pod.network.io', 'direction:receive'), prometheus: ctr('container_network_receive_bytes_total') }),
    rate('kubernetes.network.tx_bytes', 'byte/second', 'Bytes sent per pod.', { otel: ctr('k8s.pod.network.io', 'direction:transmit'), prometheus: ctr('container_network_transmit_bytes_total') }),
  ],
  sources: [
    ddGuide({
      check: 'kubelet',
      intro: 'Install the Agent as a DaemonSet with the Helm chart; the kubelet and kubernetes_state_core checks run automatically. Point it at Opsvorn with DD_DD_URL and your ingest key.',
      config: `# values.yaml (datadog/datadog Helm chart)
datadog:
  clusterName: prod-eu
  kubeStateMetricsCore:
    enabled: true
  logs:
    enabled: true
    containerCollectAll: true`,
    }),
    otelGuide({
      receiver: 'kubeletstats',
      intro: 'Run the Collector as a DaemonSet for kubeletstats and as a single Deployment for k8s_cluster (replica and restart counts). Give the service account read access to nodes/stats.',
      config: `collection_interval: 20s
auth_type: serviceAccount
endpoint: https://\${env:K8S_NODE_NAME}:10250
insecure_skip_verify: true
metric_groups: [container, pod, node]`,
    }),
    promGuide({
      exporter: 'kube-state-metrics and the kubelet cAdvisor endpoint',
      port: 8080,
      job: 'kube-state-metrics',
      run: 'helm install ksm prometheus-community/kube-state-metrics -n kube-system',
      intro: 'Scrape kube-state-metrics (port 8080) and every kubelet /metrics/cadvisor endpoint with kubernetes_sd_configs.',
    }),
  ],
  logs: [
    {
      source: 'kubelet',
      title: 'Kubelet events',
      processors: [
        { type: 'grok', name: 'klog header', rules: ['%{KLOG_LEVEL:klog.level}%{KLOG_DATE} %{TIME} +%{INT:pid:int} %{NOTSPACE:klog.file}\\] .*'], patterns: { KLOG_LEVEL: '[IWEF]', KLOG_DATE: '\\d{4}' } },
        { type: 'lookup', name: 'Level', source: 'klog.level', target: 'level', table: { I: 'info', W: 'warning', E: 'error', F: 'critical' } },
        { type: 'kv', name: 'Fields', target: 'kubelet', override: false },
        {
          type: 'category',
          name: 'Event',
          target: 'kubelet.event',
          rules: [
            { query: '"OOMKilled"', value: 'oom_killed' },
            { query: '"CrashLoopBackOff"', value: 'crash_loop' },
            { query: '"ImagePullBackOff"', value: 'image_pull_failed' },
            { query: '"ErrImagePull"', value: 'image_pull_failed' },
            { query: '"Started container"', value: 'started' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        'I0501 12:00:01.123456    1234 kuberuntime_manager.go:1050] "Started container" containerName="web" pod="shop/web-7d9f-abcde" image="ghcr.io/acme/web:1.4.2"',
        'W0501 12:00:02.000001    1234 kubelet.go:2422] "Container exited" containerName="order-worker" pod="shop/order-worker-1" exitCode=137 reason="OOMKilled" restartCount=3',
        'E0501 12:00:03.000002    1234 pod_workers.go:1300] "Error syncing pod, skipping" err="back-off 40s restarting failed container=order-worker (CrashLoopBackOff)" pod="shop/order-worker-1"',
      ],
      expect: {
        '0': { status: 'info', '@kubelet.pod': 'shop/web-7d9f-abcde', '@kubelet.event': 'started' },
        '1': { status: 'warn', '@kubelet.exitCode': 137, '@kubelet.event': 'oom_killed' },
        '2': { status: 'error', '@kubelet.event': 'crash_loop' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Kubernetes overview',
      description: 'Resource usage, restarts and deployment availability per cluster and namespace.',
      vars: [
        { name: 'cluster', tag: 'kube_cluster_name' },
        { name: 'namespace', tag: 'kube_namespace' },
      ],
      varMetric: 'kubernetes_state.deployment.replicas_desired',
      rows: [
        row(
          3,
          qv('Desired replicas', `sum:kubernetes_state.deployment.replicas_desired${K}`, { unit: 'pod' }),
          qv('Unavailable replicas', `sum:kubernetes_state.deployment.replicas_unavailable${K}`, { unit: 'pod', warn: 1, crit: 3 }),
          qv('CPU used', `sum:kubernetes.cpu.usage.total${K}`, { formula: 'a / 1000000000', unit: 'core', precision: 2 }),
          qv('Memory used', `sum:kubernetes.memory.usage${K}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('CPU by deployment', `sum:kubernetes.cpu.usage.total${K} by {kube_deployment}`, { formulas: 'a / 1000000000', unit: 'core', display: 'area', stacked: true }),
          ts('Memory by deployment', `sum:kubernetes.memory.usage${K} by {kube_deployment}`, { unit: 'byte', display: 'area', stacked: true }),
        ),
        row(
          5,
          ts('Memory against limit by pod', [`max:kubernetes.memory.usage${K} by {pod_name}`, `max:kubernetes.memory.limits${K} by {pod_name}`], { formulas: 'a / b * 100', unit: 'percent', markers: [{ value: 90, label: 'OOM risk', color: 'red' }] }),
          ts('Container restarts by pod', `max:kubernetes.containers.restarts${K} by {pod_name}`, { unit: 'restart', display: 'bars' }),
        ),
        row(
          5,
          table('Deployments', [`sum:kubernetes_state.deployment.replicas_desired${K} by {kube_deployment}`, `sum:kubernetes_state.deployment.replicas_available${K} by {kube_deployment}`, `sum:kubernetes_state.deployment.replicas_unavailable${K} by {kube_deployment}`], { aliases: ['Desired', 'Available', 'Unavailable'], unit: 'pod', reducer: 'last' }),
          top('Pods using most memory', `max:kubernetes.memory.usage${K} by {pod_name}`, { unit: 'byte', w: 3 }),
          monitorSummary('kubernetes', { w: 3 }),
        ),
        row(
          4,
          ts('Network', [`sum:kubernetes.network.rx_bytes${K}`, `sum:kubernetes.network.tx_bytes${K}`], { unit: 'byte/second', w: 6 }),
          top('Waiting containers by reason', `sum:kubernetes_state.container.status_report.count.waiting${K} by {reason}`, { unit: 'container', w: 6 }),
        ),
        row(6, logStream('source:kubelet', { title: 'Kubelet events', columns: ['host', 'status', 'kubelet.event', 'kubelet.pod'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('deployment-unavailable', 'Deployment is missing replicas', 'max:kubernetes_state.deployment.replicas_unavailable{*} by {kube_cluster_name,kube_namespace,kube_deployment}', {
      critical: 0,
      window: 600,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Some replicas have been unavailable for 10 minutes (crash loops, failed scheduling, failing readiness probes).',
      message: msg('{{group.kube_deployment}} in {{group.kube_namespace}} has {{value}} unavailable replicas.', 'kubectl describe deployment and look at the kubelet events below.'),
    }),
    formulaMonitor('memory-limit', 'Pod is close to its memory limit', ['max:kubernetes.memory.usage{*} by {kube_namespace,pod_name}', 'max:kubernetes.memory.limits{*} by {kube_namespace,pod_name}'], 'a / b * 100', {
      critical: 95,
      warning: 85,
      multiAlert: true,
      severity: 'high',
      description: 'Working set as a share of the memory limit; the OOM killer fires at 100%.',
      message: msg('{{group.pod_name}} uses {{value}}% of its memory limit.', 'Look for a leak or raise the limit.'),
    }),
    metricMonitor('restarts', 'Containers are restarting', 'monotonic_diff(max:kubernetes.containers.restarts{*} by {kube_namespace,pod_name})', {
      critical: 3,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      description: 'Restarts in the last 15 minutes.',
      message: msg('{{group.pod_name}} restarted {{value}} times in 15 minutes.'),
    }),
    logMonitor('oom-killed', 'Containers are being OOM killed', 'source:kubelet "OOMKilled"', {
      critical: 1,
      groupBy: ['host'],
      recommended: false,
      description: 'The kubelet reported containers killed for exceeding their memory limit.',
      message: msg('{{value}} OOM kills on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['kubernetes.', 'kubernetes_state.'], otel: ['k8s.'], prometheus: ['kube_', 'kubelet_'] },
    logSources: ['kubelet', 'kubernetes', 'kube-apiserver'],
  },
});
