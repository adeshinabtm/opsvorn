// Install snippets for the Kubernetes integration, shared by the Kubernetes empty state and the
// Get started guides. They match deploy/helm/vigil-k8s and deploy/kubernetes in the repository.

export interface K8sInstallContext {
  /** Public base URL of Vigil without a trailing slash. */
  base: string;
  /** Ingest key (or a placeholder). */
  key: string;
  cluster?: string;
}

const clusterOf = (c: K8sInstallContext) => c.cluster || 'my-cluster';

/** Path the cluster collector sends Kubernetes objects and events to (otlphttp appends /v1/logs). */
export const K8S_OBJECTS_PATH = '/k8s/otlp';

/** In-cluster address of the node collector Service (release vigil-k8s in namespace vigil). */
export const K8S_NODE_SERVICE = 'vigil-k8s-node.vigil.svc.cluster.local';

export function helmInstallCommand(c: K8sInstallContext): string {
  return `# From a checkout of the Opsvorn repository
helm upgrade --install vigil-k8s ./deploy/helm/vigil-k8s \\
  --namespace vigil --create-namespace \\
  --set vigil.endpoint=${c.base} \\
  --set vigil.ingestKey=${c.key} \\
  --set cluster.name=${clusterOf(c)}`;
}

/** The cluster collector alone (objects, events), next to an agent that already sends metrics and logs. */
export function helmObjectsOnlyCommand(c: K8sInstallContext): string {
  return `helm upgrade --install vigil-k8s ./deploy/helm/vigil-k8s \\
  --namespace vigil --create-namespace \\
  --set vigil.endpoint=${c.base} \\
  --set vigil.ingestKey=${c.key} \\
  --set cluster.name=${clusterOf(c)} \\
  --set nodeCollector.enabled=false \\
  --set metrics.enabled=false`;
}

export function helmValuesFile(c: K8sInstallContext): string {
  return `# values-vigil.yaml (helm upgrade --install vigil-k8s ./deploy/helm/vigil-k8s -n vigil --create-namespace -f values-vigil.yaml)
vigil:
  endpoint: ${c.base}
  # Or keep the key in a Secret you manage: existingSecret: my-secret (key "ingest-key")
  ingestKey: ${c.key}
cluster:
  name: ${clusterOf(c)}
logs:
  enabled: true
  excludeNamespaces: [kube-system]
traces:
  enabled: true
events:
  enabled: true
objects:
  enabled: true
prometheus:
  # Scrape pods annotated prometheus.io/scrape: "true"
  enabled: false
kubeletstats:
  # Kubelets serving self-signed certificates (kind, minikube, many on-prem clusters)
  insecureSkipVerify: true`;
}

export function kubectlInstallCommand(c: K8sInstallContext): string {
  return `# From a checkout of the Opsvorn repository
kubectl apply -f deploy/kubernetes/vigil-k8s.yaml

kubectl -n vigil create secret generic vigil-k8s \\
  --from-literal=ingest-key=${c.key}

kubectl -n vigil create configmap vigil-k8s-settings \\
  --from-literal=endpoint=${c.base} \\
  --from-literal=cluster-name=${clusterOf(c)}

# The collectors start as soon as the secret and settings exist
kubectl -n vigil rollout status daemonset/vigil-k8s-node
kubectl -n vigil rollout status deployment/vigil-k8s-cluster`;
}

/** Environment for application pods that send OTLP to the node collector. */
export function appOtlpEnv(): string {
  return `# In your Deployment's container spec. The node collector Service routes to the collector on the
# same node (internalTrafficPolicy: Local), which adds pod, workload and node metadata.
env:
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    value: http://${K8S_NODE_SERVICE}:4318
  - name: OTEL_SERVICE_NAME
    value: checkout
  - name: OTEL_RESOURCE_ATTRIBUTES
    value: deployment.environment.name=production,service.version=1.4.2`;
}

export function verifyCommands(): string {
  return `kubectl -n vigil get pods -l app.kubernetes.io/instance=vigil-k8s
# Collector errors (export failures, RBAC, kubelet TLS) show up here
kubectl -n vigil logs daemonset/vigil-k8s-node --tail=50
kubectl -n vigil logs deployment/vigil-k8s-cluster --tail=50`;
}

const K8S_ATTRIBUTES_EXTRACT = `    extract:
      metadata:
        - k8s.namespace.name
        - k8s.pod.name
        - k8s.pod.uid
        - k8s.pod.start_time
        - k8s.node.name
        - k8s.deployment.name
        - k8s.replicaset.name
        - k8s.statefulset.name
        - k8s.daemonset.name
        - k8s.job.name
        - k8s.cronjob.name
        - k8s.container.name
        - container.id
        - container.image.name
      # Later rules win: Datadog unified service tags override app.kubernetes.io labels
      labels:
        - { tag_name: service.name, key: app.kubernetes.io/name, from: pod }
        - { tag_name: service.version, key: app.kubernetes.io/version, from: pod }
        - { tag_name: service.name, key: tags.datadoghq.com/service, from: pod }
        - { tag_name: service.version, key: tags.datadoghq.com/version, from: pod }
        - { tag_name: deployment.environment.name, key: tags.datadoghq.com/env, from: pod }
    pod_association:
      - sources: [{ from: resource_attribute, name: k8s.pod.uid }]
      - sources: [{ from: resource_attribute, name: k8s.pod.name }, { from: resource_attribute, name: k8s.namespace.name }]
      - sources: [{ from: resource_attribute, name: k8s.pod.ip }]
      - sources: [{ from: connection }]`;

const MEMORY_LIMITER = `  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
    spike_limit_percentage: 25`;

function vigilExporter(c: K8sInstallContext, name: string, path = ''): string {
  return `  ${name}:
    endpoint: ${c.base}${path}
    headers: { Authorization: "Bearer ${c.key}" }
    compression: gzip`;
}

/**
 * Cluster-level receivers for an OpenTelemetry Collector that already runs in the cluster: a
 * complete config for ONE replica (merge it into yours).
 */
export function existingCollectorConfig(c: K8sInstallContext): string {
  return `# Run in ONE collector replica (a Deployment with replicas: 1): in a DaemonSet every node would
# report the whole cluster. Recent collectors also accept the new component names (k8s_objects,
# otlp_http...); these keep working.
receivers:
  # Cluster metrics: node conditions and allocatable, pod phases, restarts, workload replicas
  k8s_cluster:
    auth_type: serviceAccount
    collection_interval: 30s
    node_conditions_to_report: [Ready, MemoryPressure, DiskPressure, PIDPressure, NetworkUnavailable]
    allocatable_types_to_report: [cpu, memory, pods, ephemeral-storage]
  # Object state for the Kubernetes explorer, and Kubernetes events
  k8sobjects:
    auth_type: serviceAccount
    objects:
      - { name: nodes, mode: pull, interval: 60s }
      - { name: namespaces, mode: pull, interval: 60s }
      - { name: pods, mode: pull, interval: 60s }
      - { name: services, mode: pull, interval: 60s }
      - { name: persistentvolumeclaims, mode: pull, interval: 60s }
      - { name: deployments, group: apps, mode: pull, interval: 60s }
      - { name: replicasets, group: apps, mode: pull, interval: 60s }
      - { name: statefulsets, group: apps, mode: pull, interval: 60s }
      - { name: daemonsets, group: apps, mode: pull, interval: 60s }
      - { name: jobs, group: batch, mode: pull, interval: 60s }
      - { name: cronjobs, group: batch, mode: pull, interval: 60s }
      - { name: ingresses, group: networking.k8s.io, mode: pull, interval: 60s }
      - { name: horizontalpodautoscalers, group: autoscaling, mode: pull, interval: 60s }
      # Specs for Cloud Security's Kubernetes posture scan (env values and secrets redacted on intake)
      - { name: serviceaccounts, mode: pull, interval: 5m }
      - { name: replicationcontrollers, mode: pull, interval: 5m }
      - { name: roles, group: rbac.authorization.k8s.io, mode: pull, interval: 5m }
      - { name: clusterroles, group: rbac.authorization.k8s.io, mode: pull, interval: 5m }
      - { name: rolebindings, group: rbac.authorization.k8s.io, mode: pull, interval: 5m }
      - { name: clusterrolebindings, group: rbac.authorization.k8s.io, mode: pull, interval: 5m }
      - { name: networkpolicies, group: networking.k8s.io, mode: pull, interval: 5m }
      - { name: events, group: events.k8s.io, mode: watch, exclude_watch_type: [DELETED] }

processors:
${MEMORY_LIMITER}
  batch: {}
  # Keeps each request well under Opsvorn's 64 MB limit on big clusters
  batch/k8s-objects:
    send_batch_size: 1000
    send_batch_max_size: 2000
  resource/vigil-cluster:
    attributes:
      - { key: k8s.cluster.name, value: ${clusterOf(c)}, action: upsert }

exporters:
${vigilExporter(c, 'otlphttp/vigil')}
  # Kubernetes objects and events go to their own endpoint (otlphttp appends /v1/logs)
${vigilExporter(c, 'otlphttp/vigil-k8s', K8S_OBJECTS_PATH)}

service:
  pipelines:
    metrics/k8s-cluster:
      receivers: [k8s_cluster]
      processors: [memory_limiter, resource/vigil-cluster, batch]
      exporters: [otlphttp/vigil]
    logs/k8s-objects:
      receivers: [k8sobjects]
      processors: [memory_limiter, resource/vigil-cluster, batch/k8s-objects]
      exporters: [otlphttp/vigil-k8s]`;
}

/** Node-level receivers and metadata for a collector that already runs as a DaemonSet. */
export function existingNodeCollectorConfig(c: K8sInstallContext): string {
  return `# For the collector that runs as a DaemonSet. It needs K8S_NODE_NAME (spec.nodeName) and
# K8S_NODE_IP (status.hostIP) from the downward API and /var/log/pods mounted read-only.
receivers:
  # Node, pod, container and volume usage from this node's kubelet
  kubeletstats:
    auth_type: serviceAccount
    endpoint: https://\${env:K8S_NODE_IP}:10250
    # Kubelets with self-signed serving certificates
    insecure_skip_verify: true
    collection_interval: 30s
    metric_groups: [node, pod, container, volume]
  # Container logs: parses docker, containerd and CRI-O formats and reads pod, namespace and
  # container from the path
  filelog/pods:
    include: [/var/log/pods/*/*/*.log]
    start_at: end
    include_file_path: true
    operators:
      - type: container

processors:
${MEMORY_LIMITER}
  batch: {}
  # Pod, workload and container metadata, for pods on this node
  k8sattributes:
    auth_type: serviceAccount
    filter:
      node_from_env_var: K8S_NODE_NAME
${K8S_ATTRIBUTES_EXTRACT}
  resource/vigil-cluster:
    attributes:
      - { key: k8s.cluster.name, value: ${clusterOf(c)}, action: upsert }
      - { key: k8s.node.name, value: "\${env:K8S_NODE_NAME}", action: insert }
      # In Opsvorn, the host of anything running on a node is the node
      - { key: host.name, value: "\${env:K8S_NODE_NAME}", action: upsert }

exporters:
${vigilExporter(c, 'otlphttp/vigil')}

service:
  pipelines:
    metrics/k8s-node:
      receivers: [kubeletstats]
      processors: [memory_limiter, k8sattributes, resource/vigil-cluster, batch]
      exporters: [otlphttp/vigil]
    logs/k8s-pods:
      receivers: [filelog/pods]
      processors: [memory_limiter, k8sattributes, resource/vigil-cluster, batch]
      exporters: [otlphttp/vigil]
    # In the pipelines that receive your applications' OTLP, add k8sattributes and
    # resource/vigil-cluster after memory_limiter.`;
}

export function existingCollectorRbac(): string {
  return `# The collector's ServiceAccount needs read access for k8sattributes, k8s_cluster and k8sobjects
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: otel-collector-vigil
rules:
  - apiGroups: [""]
    resources: [nodes, namespaces, pods, services, endpoints, events, persistentvolumeclaims, replicationcontrollers, resourcequotas, serviceaccounts]
    verbs: [get, list, watch]
  # kubeletstats. extra_metadata_labels and the *_utilization metrics also need get on nodes/pods
  # (nodes/proxy on older kubelets), which allows more than reading: grant it only if you use them.
  - apiGroups: [""]
    resources: [nodes/stats]
    verbs: [get]
  - apiGroups: [apps]
    resources: [deployments, replicasets, statefulsets, daemonsets]
    verbs: [get, list, watch]
  - apiGroups: [batch]
    resources: [jobs, cronjobs]
    verbs: [get, list, watch]
  - apiGroups: [networking.k8s.io]
    resources: [ingresses, networkpolicies]
    verbs: [get, list, watch]
  - apiGroups: [autoscaling]
    resources: [horizontalpodautoscalers]
    verbs: [get, list, watch]
  - apiGroups: [events.k8s.io]
    resources: [events]
    verbs: [get, list, watch]
  # Kubernetes posture scan
  - apiGroups: [rbac.authorization.k8s.io]
    resources: [roles, clusterroles, rolebindings, clusterrolebindings]
    verbs: [get, list, watch]`;
}

/** Datadog Helm chart values that point an existing Datadog Agent at Vigil. */
export function datadogAgentValues(c: K8sInstallContext): string {
  const tls = c.base.startsWith('https:');
  return `# helm upgrade --install datadog datadog/datadog -f datadog-vigil.yaml
datadog:
  # An Opsvorn ingest key. Or apiKeyExistingSecret: a Secret holding the key under "api-key"
  apiKey: ${c.key}
  # Metrics, service checks and agent metadata go to Opsvorn's Datadog-compatible intake
  # (the Cluster Agent inherits this URL)
  dd_url: ${c.base}
  clusterName: ${clusterOf(c)}
  # kube-state-metrics core check: pods, deployments, nodes... (runs in the Cluster Agent)
  kubeStateMetricsCore:
    enabled: true
  logs:
    enabled: true
    containerCollectAll: true
  # Send traces with OpenTelemetry instead (the node collector or the OTLP endpoint)
  apm:
    socketEnabled: false
    portEnabled: false
  # These features report to Datadog-only intakes that Opsvorn does not provide
  remoteConfiguration:
    enabled: false
  orchestratorExplorer:
    enabled: false
  processAgent:
    enabled: false
    processDiscovery: false
    containerCollection: false
  containerImageCollection:
    enabled: false
  containerLifecycle:
    enabled: false
  discovery:
    enabled: false
  env:
    - { name: DD_SERIALIZER_COMPRESSOR_KIND, value: zlib }
    - { name: DD_AGENT_TELEMETRY_ENABLED, value: "false" }
    - { name: DD_LOGS_CONFIG_FORCE_USE_HTTP, value: "true" }
    - { name: DD_LOGS_CONFIG_LOGS_DD_URL, value: "${hostOf(c.base)}:${portOf(c.base)}" }
    - { name: DD_LOGS_CONFIG_LOGS_NO_SSL, value: "${tls ? 'false' : 'true'}" }
    - { name: DD_LOGS_CONFIG_COMPRESSION_KIND, value: gzip }
remoteConfiguration:
  enabled: false
clusterAgent:
  enabled: true
  env:
    - { name: DD_SERIALIZER_COMPRESSOR_KIND, value: zlib }
    - { name: DD_AGENT_TELEMETRY_ENABLED, value: "false" }`;
}

/** Installs the OpenTelemetry Operator without cert-manager (self-signed webhook certificate). */
export function operatorInstall(): string {
  return `helm repo add open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts
helm repo update
helm upgrade --install opentelemetry-operator open-telemetry/opentelemetry-operator \\
  --namespace opentelemetry-operator-system --create-namespace \\
  --set manager.collectorImage.repository=otel/opentelemetry-collector-k8s \\
  --set admissionWebhooks.certManager.enabled=false \\
  --set admissionWebhooks.autoGenerateCert.enabled=true`;
}

/** Instrumentation resource that sends to the Vigil node collector. */
export function operatorInstrumentation(): string {
  return `apiVersion: opentelemetry.io/v1alpha1
kind: Instrumentation
metadata:
  name: vigil
  namespace: vigil
spec:
  # Java, Python, .NET and Go auto-instrumentation export OTLP/HTTP
  exporter:
    endpoint: http://${K8S_NODE_SERVICE}:4318
  propagators: [tracecontext, baggage]
  sampler:
    type: parentbased_traceidratio
    argument: "1"
  # Older Node.js images only export OTLP/gRPC, newer ones default to OTLP/HTTP: pin gRPC for both
  nodejs:
    env:
      - { name: OTEL_EXPORTER_OTLP_PROTOCOL, value: grpc }
      - { name: OTEL_EXPORTER_OTLP_ENDPOINT, value: "http://${K8S_NODE_SERVICE}:4317" }`;
}

export function operatorAnnotations(): string {
  return `# Opt a workload in with one pod-template annotation (the Instrumentation lives in namespace "vigil")
kubectl -n shop patch deployment checkout --type merge -p '{
  "spec": {"template": {"metadata": {"annotations": {
    "instrumentation.opentelemetry.io/inject-nodejs": "vigil/vigil"
  }}}}}'
# Or opt in a whole namespace: kubectl annotate namespace shop instrumentation.opentelemetry.io/inject-java=vigil/vigil
# Other languages: inject-java, inject-python, inject-dotnet,
# inject-go (also set instrumentation.opentelemetry.io/otel-go-auto-target-exe)`;
}

function hostOf(base: string): string {
  try {
    return new URL(base).hostname;
  } catch {
    return base;
  }
}

function portOf(base: string): string {
  try {
    const u = new URL(base);
    return u.port || (u.protocol === 'https:' ? '443' : '80');
  } catch {
    return '443';
  }
}
