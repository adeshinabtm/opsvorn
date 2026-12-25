# Kubernetes

Opsvorn shows a whole Kubernetes cluster: nodes, namespaces, workloads, pods and containers with
their status and problems, Kubernetes events, and the logs, traces and metrics of what runs on it,
all tagged with cluster, namespace, workload, pod, container and node. There are three ways to send
the data:

- **The Opsvorn chart**, with [Helm](#helm) or [kubectl](#kubectl): two upstream OpenTelemetry
  Collectors, one on every node and one for the cluster. Everything on this page works.
- **[An OpenTelemetry Collector you already run](#an-opentelemetry-collector-you-already-run)**:
  add the Kubernetes receivers and processors and one more exporter.
- **[A Datadog Agent you already run](#a-datadog-agent-you-already-run)**: point it at Opsvorn.
  Objects are derived from its metrics. Add the chart's cluster collector for full object state.

Clusters appear under **Infrastructure → Kubernetes** (`/infrastructure/kubernetes`) within a
minute of the first data. **Data sources → Get started** has the same setup steps with your URL
filled in (guides `kubernetes-helm`, `kubernetes-kubectl`, `kubernetes-otel-collector`,
`kubernetes-datadog-agent` and `kubernetes-operator`), and the Kubernetes tab shows them while no
cluster has reported yet.

| Path | Contents |
|---|---|
| `deploy/helm/opsvorn-k8s/` | The Helm chart. Its [README](../../deploy/helm/opsvorn-k8s/README.md) lists every value and the design notes. |
| `deploy/kubernetes/opsvorn-k8s.yaml` | The chart rendered with its defaults, for `kubectl apply`. |
| `deploy/kubernetes/examples/` | `example-app.yaml` (an app that sends OTLP to the node collector), `instrumentation.yaml` (OpenTelemetry Operator), `datadog-values.yaml` (Datadog chart values). |
| `apps/server/src/api/kubernetes-intake.ts` | The `/k8s/otlp` intake. |
| `apps/server/src/api/kubernetes.ts` | The REST API under `/api/v1/kubernetes`. |
| `apps/server/src/telemetry/kubernetes/` | Decoding, the object store, the metric-derived inventory, problems and change events. |
| `apps/server/src/shared/kubernetes.ts` | Types, status rules, tag keys and links, shared with the web app. |
| `apps/web/src/pages/infrastructure/kubernetes/` | The Kubernetes tab. |

## Setup

Create an ingest key first under **Data sources → Ingest keys**. The examples use
`https://opsvorn.example.com` for your Opsvorn URL (`OPSVORN_BASE_URL`), `<OPSVORN_INGEST_KEY>` for the key
and `prod-us-east-1` for the cluster name. Give every cluster its own name: it is how Opsvorn tells
clusters apart, and data without one lands in a cluster called `default`.

### Helm

Every Opsvorn workspace serves the chart at `/install/kubernetes-chart.tgz`:

```sh
helm upgrade --install opsvorn-k8s https://opsvorn.example.com/install/kubernetes-chart.tgz \
  --namespace opsvorn --create-namespace \
  --set opsvorn.endpoint=https://opsvorn.example.com \
  --set opsvorn.ingestKey=<OPSVORN_INGEST_KEY> \
  --set cluster.name=prod-us-east-1
```

The same settings as a values file:

```yaml
# values-opsvorn.yaml (helm upgrade --install opsvorn-k8s https://opsvorn.example.com/install/kubernetes-chart.tgz -n opsvorn --create-namespace -f values-opsvorn.yaml)
opsvorn:
  endpoint: https://opsvorn.example.com
  # Or keep the key in a Secret you manage: existingSecret: my-secret (key "ingest-key")
  ingestKey: <OPSVORN_INGEST_KEY>
cluster:
  name: prod-us-east-1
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
  insecureSkipVerify: true
```

The chart README has every value, including how to keep the key out of Helm values
(`opsvorn.existingSecret`), limit logs to some namespaces, and run two cluster collectors with leader
election.

If the namespace enforces the `baseline` or `restricted` Pod Security level, the node collector is
rejected (it mounts host paths and opens host ports). Label the namespace:

```sh
kubectl label namespace opsvorn pod-security.kubernetes.io/enforce=privileged
```

### kubectl

Without Helm, apply the chart rendered with its defaults, then create the key and the settings.
The collectors start as soon as both exist.

```sh
kubectl apply -f https://opsvorn.example.com/install/kubernetes.yaml

kubectl -n opsvorn create secret generic opsvorn-k8s \
  --from-literal=ingest-key=<OPSVORN_INGEST_KEY>

kubectl -n opsvorn create configmap opsvorn-k8s-settings \
  --from-literal=endpoint=https://opsvorn.example.com \
  --from-literal=cluster-name=prod-us-east-1

# The collectors start as soon as the secret and settings exist
kubectl -n opsvorn rollout status daemonset/opsvorn-k8s-node
kubectl -n opsvorn rollout status deployment/opsvorn-k8s-cluster
```

The manifest creates the `opsvorn` namespace with the `privileged` Pod Security label.

### An OpenTelemetry Collector you already run

Add two configurations to your collectors: cluster-level receivers to **one** replica, and
node-level receivers and metadata to the collector that runs on every node. Objects and events go
to their own endpoint, `<OPSVORN_BASE_URL>/k8s/otlp` (the `otlphttp` exporter appends `/v1/logs`).
Sent to the plain `/v1/logs` endpoint, they would be stored as ordinary JSON logs and the
Kubernetes tab would stay empty.

Cluster level, in a collector with exactly one replica:

```yaml
# Run in ONE collector replica (a Deployment with replicas: 1): in a DaemonSet every node would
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
  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
    spike_limit_percentage: 25
  batch: {}
  # Keeps each request well under Opsvorn's 64 MB limit on big clusters
  batch/k8s-objects:
    send_batch_size: 1000
    send_batch_max_size: 2000
  resource/opsvorn-cluster:
    attributes:
      - { key: k8s.cluster.name, value: prod-us-east-1, action: upsert }

exporters:
  otlphttp/opsvorn:
    endpoint: https://opsvorn.example.com
    headers: { Authorization: "Bearer <OPSVORN_INGEST_KEY>" }
    compression: gzip
  # Kubernetes objects and events go to their own endpoint (otlphttp appends /v1/logs)
  otlphttp/opsvorn-k8s:
    endpoint: https://opsvorn.example.com/k8s/otlp
    headers: { Authorization: "Bearer <OPSVORN_INGEST_KEY>" }
    compression: gzip

service:
  pipelines:
    metrics/k8s-cluster:
      receivers: [k8s_cluster]
      processors: [memory_limiter, resource/opsvorn-cluster, batch]
      exporters: [otlphttp/opsvorn]
    logs/k8s-objects:
      receivers: [k8sobjects]
      processors: [memory_limiter, resource/opsvorn-cluster, batch/k8s-objects]
      exporters: [otlphttp/opsvorn-k8s]
```

Node level, in the collector that runs as a DaemonSet:

```yaml
# For the collector that runs as a DaemonSet. It needs K8S_NODE_NAME (spec.nodeName) and
# K8S_NODE_IP (status.hostIP) from the downward API and /var/log/pods mounted read-only.
receivers:
  # Node, pod, container and volume usage from this node's kubelet
  kubeletstats:
    auth_type: serviceAccount
    endpoint: https://${env:K8S_NODE_IP}:10250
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
  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
    spike_limit_percentage: 25
  batch: {}
  # Pod, workload and container metadata, for pods on this node
  k8sattributes:
    auth_type: serviceAccount
    filter:
      node_from_env_var: K8S_NODE_NAME
    extract:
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
      - sources: [{ from: connection }]
  resource/opsvorn-cluster:
    attributes:
      - { key: k8s.cluster.name, value: prod-us-east-1, action: upsert }
      - { key: k8s.node.name, value: "${env:K8S_NODE_NAME}", action: insert }
      # In Opsvorn, the host of anything running on a node is the node
      - { key: host.name, value: "${env:K8S_NODE_NAME}", action: upsert }

exporters:
  otlphttp/opsvorn:
    endpoint: https://opsvorn.example.com
    headers: { Authorization: "Bearer <OPSVORN_INGEST_KEY>" }
    compression: gzip

service:
  pipelines:
    metrics/k8s-node:
      receivers: [kubeletstats]
      processors: [memory_limiter, k8sattributes, resource/opsvorn-cluster, batch]
      exporters: [otlphttp/opsvorn]
    logs/k8s-pods:
      receivers: [filelog/pods]
      processors: [memory_limiter, k8sattributes, resource/opsvorn-cluster, batch]
      exporters: [otlphttp/opsvorn]
    # In the pipelines that receive your applications' OTLP, add k8sattributes and
    # resource/opsvorn-cluster after memory_limiter.
```

The collectors' ServiceAccount needs read access (the reasons are in [RBAC](#rbac)):

```yaml
# The collector's ServiceAccount needs read access for k8sattributes, k8s_cluster and k8sobjects
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: otel-collector-opsvorn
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
    verbs: [get, list, watch]
```

Bind it to the collectors' ServiceAccounts with a ClusterRoleBinding. Without `k8sobjects`, the
tab still works from the `k8s_cluster` and `kubeletstats` metrics, with less detail (see
[What each setup gives you](#what-each-setup-gives-you)). The chart's own collector config is the
complete reference: `helm template` it, or read `deploy/kubernetes/opsvorn-k8s.yaml`. It also
cleans up container log lines (see [Container log parsing](../../deploy/helm/opsvorn-k8s/README.md#container-log-parsing)).

### A Datadog Agent you already run

Point the Agent and the Cluster Agent at Opsvorn's Datadog-compatible intake with these values for
the official `datadog/datadog` chart (also in `deploy/kubernetes/examples/datadog-values.yaml`):

```yaml
# helm upgrade --install datadog datadog/datadog -f datadog-opsvorn.yaml
datadog:
  # An Opsvorn ingest key. Or apiKeyExistingSecret: a Secret holding the key under "api-key"
  apiKey: <OPSVORN_INGEST_KEY>
  # Metrics, service checks and agent metadata go to Opsvorn's Datadog-compatible intake
  # (the Cluster Agent inherits this URL)
  dd_url: https://opsvorn.example.com
  clusterName: prod-us-east-1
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
    - { name: DD_LOGS_CONFIG_LOGS_DD_URL, value: "opsvorn.example.com:443" }
    - { name: DD_LOGS_CONFIG_LOGS_NO_SSL, value: "false" }
    - { name: DD_LOGS_CONFIG_COMPRESSION_KIND, value: gzip }
remoteConfiguration:
  enabled: false
clusterAgent:
  enabled: true
  env:
    - { name: DD_SERIALIZER_COMPRESSOR_KIND, value: zlib }
    - { name: DD_AGENT_TELEMETRY_ENABLED, value: "false" }
```

For a plain-HTTP Opsvorn, use its host and port in `DD_LOGS_CONFIG_LOGS_DD_URL` and set
`DD_LOGS_CONFIG_LOGS_NO_SSL` to `"true"`.

Opsvorn then builds nodes, pods, containers and workloads from the kubelet and kube-state-metrics
core metrics (the [metric mapping](#metrics--objects) lists which), and the Agent's container logs
arrive with their `kube_*` tags. The Agent has no equivalent of the object state and events the
chart's cluster collector sends. To get them, install the chart next to the Agent with only the
cluster collector:

```sh
helm upgrade --install opsvorn-k8s https://opsvorn.example.com/install/kubernetes-chart.tgz \
  --namespace opsvorn --create-namespace \
  --set opsvorn.endpoint=https://opsvorn.example.com \
  --set opsvorn.ingestKey=<OPSVORN_INGEST_KEY> \
  --set cluster.name=prod-us-east-1 \
  --set nodeCollector.enabled=false \
  --set metrics.enabled=false
```

Use the same cluster name as `datadog.clusterName`, so the Agent's metrics and logs and the
collector's objects land in one cluster. The Agent's payloads go through Opsvorn's Datadog intake
(see [Datadog Agent and API](../telemetry/ingest.md#datadog-agent-and-api)).

The Kubernetes mapping is tested with metric series that carry the metric names and tags of the
Agent's kubelet and kube-state-metrics core checks, and the development simulator sends such series
through `/api/v2/series`. It has not been run against a live Agent in a cluster: expect this setup
to work, but it is not verified end to end.

### Application telemetry

Point instrumented pods at the node collector on their own node. It adds the Kubernetes metadata
(pod, workload, namespace, node, cluster) before it forwards to Opsvorn, so the pods need no ingest
key:

```yaml
# In your Deployment's container spec. The node collector Service routes to the collector on the
# same node (internalTrafficPolicy: Local), which adds pod, workload and node metadata.
env:
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    value: http://opsvorn-k8s-node.opsvorn.svc.cluster.local:4318
  - name: OTEL_SERVICE_NAME
    value: checkout
  - name: OTEL_RESOURCE_ATTRIBUTES
    value: deployment.environment.name=production,service.version=1.4.2
```

Or use the host port: `value: http://$(HOST_IP):4318`, with `HOST_IP` set from `status.hostIP`.
gRPC works on port 4317 of the same Service.

### OpenTelemetry Operator

The [OpenTelemetry Operator](https://github.com/open-telemetry/opentelemetry-operator) injects
auto-instrumentation into pods, so applications send traces, metrics and logs without code
changes. Install it without cert-manager:

```sh
helm repo add open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts
helm repo update
helm upgrade --install opentelemetry-operator open-telemetry/opentelemetry-operator \
  --namespace opentelemetry-operator-system --create-namespace \
  --set manager.collectorImage.repository=otel/opentelemetry-collector-k8s \
  --set admissionWebhooks.certManager.enabled=false \
  --set admissionWebhooks.autoGenerateCert.enabled=true
```

Create an `Instrumentation` that sends to the Opsvorn node collector
(`deploy/kubernetes/examples/instrumentation.yaml`):

```yaml
apiVersion: opentelemetry.io/v1alpha1
kind: Instrumentation
metadata:
  name: opsvorn
  namespace: opsvorn
spec:
  # Java, Python, .NET and Go auto-instrumentation export OTLP/HTTP
  exporter:
    endpoint: http://opsvorn-k8s-node.opsvorn.svc.cluster.local:4318
  propagators: [tracecontext, baggage]
  sampler:
    type: parentbased_traceidratio
    argument: "1"
  # Older Node.js images only export OTLP/gRPC, newer ones default to OTLP/HTTP: pin gRPC for both
  nodejs:
    env:
      - { name: OTEL_EXPORTER_OTLP_PROTOCOL, value: grpc }
      - { name: OTEL_EXPORTER_OTLP_ENDPOINT, value: "http://opsvorn-k8s-node.opsvorn.svc.cluster.local:4317" }
```

Then opt workloads in with a pod-template annotation:

```sh
# Opt a workload in with one pod-template annotation (the Instrumentation lives in namespace "opsvorn")
kubectl -n shop patch deployment checkout --type merge -p '{
  "spec": {"template": {"metadata": {"annotations": {
    "instrumentation.opentelemetry.io/inject-nodejs": "opsvorn/opsvorn"
  }}}}}'
# Or opt in a whole namespace: kubectl annotate namespace shop instrumentation.opentelemetry.io/inject-java=opsvorn/opsvorn
# Other languages: inject-java, inject-python, inject-dotnet,
# inject-go (also set instrumentation.opentelemetry.io/otel-go-auto-target-exe)
```

The Operator steps follow the Operator's own documentation. They have not been run against a live
cluster here.

### Verify

```sh
kubectl -n opsvorn get pods -l app.kubernetes.io/instance=opsvorn-k8s
# Collector errors (export failures, RBAC, kubelet TLS) show up here
kubectl -n opsvorn logs daemonset/opsvorn-k8s-node --tail=50
kubectl -n opsvorn logs deployment/opsvorn-k8s-cluster --tail=50
```

Within a minute the cluster appears on the Kubernetes tab with its nodes, pods and workloads.
**Data sources → Usage** shows what arrived, by signal and source. If nothing shows up, see
[Troubleshooting](#troubleshooting).

## How it works

```
 Kubernetes cluster                                          Opsvorn
 ──────────────────                                          ─────
 node collector (DaemonSet, one pod per node)
   otlp  ◄── your pods (traces, metrics, logs) ─┐
   kubelet_stats  node/pod/container/volume ────┤ k8s_attributes      /v1/metrics ──► metric store ──┐
   host_metrics   cpu, memory, disk, fs, net ───┤ resource_detection  /v1/logs ─────► log store      │
   file_log       /var/log/pods/*/*/*.log ──────┤ resource            /v1/traces ───► span store     │
   prometheus     annotated pods (opt-in) ──────┘ (cluster, node,                                    │
                                                   host.name = node)                                 │
 cluster collector (Deployment, one replica)                                                         │
   k8s_cluster    conditions, phases, restarts,                                                      │
                  replicas, HPAs, allocatable ─────────────────────► /v1/metrics ──► metric store ───┤
   k8s_objects    13 kinds pulled every 60 s,                                                        │
                  events watched ──────────────────────► /k8s/otlp/v1/logs                           │
                                                          │                                          │
                                                          ├─ objects ──► k8s_objects ◄───────────────┤
                                                          │              k8s_clusters      kubernetes.inventory
                                                          │                   │            (every 60 s, leader):
                                                          └─ events ───► log store         objects and usage
                                                             (source:kubernetes)           from metrics
                                                                              │
                                        problems · rollout and scaling change events · nodes as hosts
                                                                              │
                                                            Infrastructure → Kubernetes, host pages

 Datadog Agent and Cluster Agent (instead of the node collector)
   kubelet and kube-state-metrics core checks ──► /api/v2/series ──► metric store ──► kubernetes.inventory
   container logs ──► /api/v2/logs ──► log store
```

Object state reaches Opsvorn two ways:

- **Snapshots.** The cluster collector's `k8s_objects` receiver lists every pulled kind every
  `objects.interval` (60 s by default) and sends each object as one OTLP log record to
  `/k8s/otlp/v1/logs`. Opsvorn upserts them into `k8s_objects` and works out status, health,
  problems and rollouts. An object missing from three consecutive pulls of its kind is marked
  deleted. Kubernetes events are watched, not pulled: they arrive within seconds and are written to
  the log store.
- **Metrics.** Every 60 seconds the `kubernetes.inventory` loop (leader only) reads the newest
  Kubernetes series from the metric store: `k8s_cluster` and `kubeletstats` from OpenTelemetry, the
  kubelet and kube-state-metrics core checks from the Datadog Agent. It builds the same objects
  from them, for clusters (or kinds) without a fresh snapshot, and stores CPU and memory usage for
  every object either way. Metric-derived objects are marked deleted when their series stop while
  the rest of the cluster keeps reporting.

A snapshot pulled in the last 10 minutes always wins over metrics for its kind, so with the chart
the explorer shows the API server's view and metrics only add usage.

### What each collector collects

| Collector | Component | What | Signal |
|---|---|---|---|
| Node | `otlp` (4317 gRPC, 4318 HTTP) | Traces, metrics and logs from applications on the node | as sent |
| | `kubelet_stats` | CPU, memory, filesystem, network and volume usage of the node, its pods and containers, from the kubelet on the node, every 30 s | metrics |
| | `host_metrics` | The node's CPU, load, memory, disks, filesystems and network, read through the host root | metrics |
| | `file_log` | Container log files of the node's pods under `/var/log/pods`, minus the chart's own pods and `logs.excludeNamespaces` | logs |
| | `prometheus` (opt-in) | Pods on the node annotated `prometheus.io/scrape: "true"` | metrics |
| | `k8s_attributes` | Adds namespace, pod name and uid, start time, node, deployment, replicaset, statefulset, daemonset, job, cronjob, container name, container id and image name to everything from its node's pods, and `service.name`, `service.version` and `deployment.environment.name` from pod labels when the sender did not set them (see [Telemetry through the collectors](#telemetry-through-the-collectors)) | |
| | `resource_detection` | Cloud provider, region, zone and instance type (the `env`, `eks`, `ec2`, `gcp` (GCE and GKE), `aks` and `azure` detectors; those that do not apply are skipped) and `os.type` | |
| | `resource` | `k8s.cluster.name`, `k8s.node.name`, `host.name` = the node | |
| Cluster | `k8s_cluster` | Node conditions and allocatable, pod phases and status reasons, container restarts, readiness, requests, limits and states, workload replicas, job and cronjob counts, HPA replicas, namespace and PVC phases, every 30 s | metrics |
| | `k8s_objects` | Nodes, namespaces, pods, services, persistentvolumeclaims, deployments, replicasets, statefulsets, daemonsets, jobs, cronjobs, ingresses and horizontalpodautoscalers (pulled), and `events.k8s.io` events (watched). With `objects.posture`, also serviceaccounts, replicationcontrollers, roles, clusterroles, rolebindings, clusterrolebindings and networkpolicies every 5 minutes, for the [Kubernetes posture scan](#kubernetes-posture) | objects, events |

The chart also turns on some optional `k8s_cluster` metrics and resource attributes the inventory
uses when there is no snapshot: `k8s.container.status.reason`, `k8s.container.status.state`,
`k8s.pod.status_reason`, `k8s.persistentvolumeclaim.status.phase`, and the
`k8s.container.status.last_terminated_reason`, `k8s.kubelet.version`, `container.runtime`, `os.*`,
`k8s.pod.qos_class` and `k8s.hpa.scaletargetref.*` resource attributes. Copy them from the chart's
config if you run your own collector without `k8sobjects`.

### What each setup gives you

| | Opsvorn chart | Your Collector (with `k8sobjects`) | Datadog Agent | Datadog Agent + chart's cluster collector |
|---|---|---|---|---|
| Nodes, namespaces, pods, containers, Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, CronJobs | yes | yes | from metrics | yes |
| PVCs and HPAs | yes | yes | from metrics | yes |
| Services and Ingresses | yes | yes | no | yes |
| Labels, annotations, owners, selectors, conditions with messages, scheduler messages | yes | yes | no: owners from the workload tags; node zone, region, instance type, OS and role labels from tags | yes |
| Pod status reasons (CrashLoopBackOff, ImagePullBackOff, OOMKilled…) | yes | yes | from the waiting and terminated `reason` tags | yes |
| Problems | all | all | all that the metrics support (see [Metrics-only clusters](#metrics-only-clusters)) | all |
| Kubernetes events | yes | yes | no | yes |
| Rollout change events | yes | yes | no | yes |
| Scaling and node join/leave change events | yes | yes | yes | yes |
| CPU and memory usage of nodes, pods and containers | yes | with `kubeletstats` | yes (kubelet check) | yes (kubelet check) |
| Container logs tagged with Kubernetes metadata | yes | with `filelog` and `k8sattributes` | yes (`kube_*` tags) | yes |
| Application traces, metrics and logs tagged with Kubernetes metadata | yes (send to the node collector) | when your app pipelines use `k8sattributes` | metrics and logs through the Agent; traces with OTLP | as Datadog Agent |

### RBAC

Everything is read-only and cluster-wide. Secrets and ConfigMaps are never read.

| Who | API group | Resources | Verbs | Why |
|---|---|---|---|---|
| Node collector | core | pods, namespaces, nodes | get, list, watch | `k8s_attributes` looks up the pod behind each record (only pods on its own node) and namespace and node metadata; `resource_detection` reads the node on EKS. |
| | core | nodes/stats | get | `kubelet_stats` reads the kubelet's stats summary. |
| | apps | replicasets | get, list, watch | `k8s_attributes` resolves a pod's ReplicaSet to its Deployment. |
| | batch | jobs | get, list, watch | `k8s_attributes` resolves a pod's Job to its CronJob. |
| | core | nodes/pods, nodes/proxy | get | Only with `rbac.nodesProxy=true`, for `extra_metadata_labels` and the `*_utilization` metrics. `nodes/proxy` also allows running commands in any pod through the kubelet API, so it is off by default. |
| Cluster collector | core | nodes, namespaces, pods, services, endpoints, events, persistentvolumeclaims, persistentvolumes, replicationcontrollers, resourcequotas | get, list, watch | What `k8s_cluster` watches and `k8s_objects` pulls. |
| | apps | deployments, replicasets, statefulsets, daemonsets | get, list, watch | Workload replicas and object state. |
| | batch | jobs, cronjobs | get, list, watch | Job and CronJob state. |
| | autoscaling | horizontalpodautoscalers | get, list, watch | HPA replicas and object state. |
| | networking.k8s.io | ingresses | get, list, watch | Ingress object state. |
| | events.k8s.io | events | get, list, watch | The events watch. |
| | core | serviceaccounts | get, list, watch | Only with `objects.posture`: token automounting, for the posture scan. |
| | rbac.authorization.k8s.io | roles, clusterroles, rolebindings, clusterrolebindings | get, list, watch | Only with `objects.posture`: who can do what, for the posture scan. |
| | networking.k8s.io | networkpolicies | get, list, watch | Only with `objects.posture`: namespaces without network policies, for the posture scan. |
| | coordination.k8s.io | leases (Role in the release namespace) | get, list, watch, create, update, patch | Only with `clusterCollector.leaderElection.enabled`. |

The Datadog Agent uses the RBAC its own chart creates.

## Intake reference

| Method and path | Body | Response |
|---|---|---|
| `POST /k8s/otlp/v1/logs` | OTLP `ExportLogsServiceRequest`: `application/x-protobuf` or `application/json` (sniffed when there is no `Content-Type`; other types get `415`). `Content-Encoding` gzip, deflate, br, snappy or zstd (zstd needs a Node.js runtime that supports it). | `200` with an `ExportLogsServiceResponse` in the request's format: `{}`, or `partialSuccess` with `rejectedLogRecords` and up to 5 distinct error messages. |
| `POST /k8s/otlp/v1/metrics`, `POST /k8s/otlp/v1/traces` | | `404`, with a message to send them to `/v1/metrics` or `/v1/traces`. |

The endpoint is served at the root of the base URL, like the OTLP endpoints, and takes the same
ingest keys (see [Authentication](../telemetry/ingest.md#authentication)): `Authorization: Bearer
<key>` from a collector. Bodies are limited by `OPSVORN_INTAKE_MAX_BODY_MB` (16 MB as sent) and
`OPSVORN_INTAKE_MAX_DECOMPRESSED_MB` (64 MB decompressed). Errors come back as JSON
`{code, message, error}`, or as a protobuf `google.rpc.Status` for protobuf requests: `400`
(invalid body), `401`, `403`, `413` (`Request body exceeds N MB`), `415`, `429` and `503` (with
`Retry-After: 30`; `503` also when the object store fails, so collectors retry).

**Cluster name.** The resource attribute `k8s.cluster.name`, else the `X-Opsvorn-Cluster` header,
else `default`. Names are trimmed, 1–253 printable characters.

**Records.** Each log record's body is one of:

| Body | Source | What Opsvorn does |
|---|---|---|
| A Kubernetes object (`kind`, `metadata`, `spec`, `status`) | `k8s_objects` pull mode; the record attribute `k8s.resource.name` names the resource | Upserted as a snapshot of the kind, observed at the record's observed time. The kind comes from `kind`, else from `k8s.resource.name`. |
| `{type, object}` with `type` `ADDED`, `MODIFIED` or `DELETED` | `k8s_objects` watch mode | Upserted, or marked deleted. `BOOKMARK` and `ERROR` are skipped. |
| A `v1` or `events.k8s.io/v1` Event (pulled or watched) | `kind: Event`, resource `events`, or a body with `involvedObject`/`regarding` and `reason` | Written to the log store (below). Deleted events are skipped. |
| Any other kind (ConfigMaps, custom resources…) | | Skipped without an error. |

A body that is not an object, an object without a valid `metadata.name`, or an event with neither
a reason nor a message is rejected and counted in `rejectedLogRecords`; the rest of the request is
kept.

## Field mapping

### Objects

| Kubernetes | Opsvorn |
|---|---|
| `metadata.name`, `namespace`, `uid` | Name, namespace (none for nodes and namespaces), uid. Names up to 253 characters. |
| `metadata.labels` | Labels, searchable as `key:value`. Up to 64, values up to 256 characters. |
| `metadata.annotations` | Annotations, on the object page. Up to 32, values up to 512 characters. `kubectl.kubernetes.io/last-applied-configuration` is skipped. |
| `metadata.ownerReferences` | Owner: the controller reference, else the first. Workload: the top owner (a ReplicaSet's Deployment, a Job's CronJob). |
| `metadata.creationTimestamp`, `deletionTimestamp` | Age; `Terminating`. |
| Pod `spec.nodeName` | Node, and the host in Opsvorn. |
| Pod `status` (`phase`, `reason`, `message`, `conditions`, init and app `containerStatuses`) | Status, health, ready containers, restarts, each container's state and last termination, the scheduler's message when `PodScheduled` is false. |
| Pod `spec.containers[].resources`, `image` | Requests, limits, containers without a memory limit, images. |
| Pod `podIP`, `hostIP`, `qosClass`, `startTime`, `serviceAccountName`, `priorityClassName`, PVC volumes | Details on the object page. |
| Workload `spec.replicas`, `status.*Replicas`, `conditions`, `selector`, `paused`, `strategy` | Replicas (desired, current, ready, available, updated), status, health, selector. |
| Workload revision | `deployment.kubernetes.io/revision` (Deployments, ReplicaSets) or `status.updateRevision` (StatefulSets). |
| Workload pod template | Images, requests and limits, and a hash of the template that detects rollouts (`kubectl rollout restart` included). |
| Node `conditions`, `capacity`, `allocatable`, `nodeInfo`, `taints`, `unschedulable`, `providerID`, addresses, role, zone, region and instance-type labels | Status, health, details, and the host (below). |
| Job `active`, `succeeded`, `failed`, `conditions`, `completions`, `parallelism`, start and completion times | Job status and details. |
| CronJob `schedule`, `suspend`, `active`, `lastScheduleTime`, `lastSuccessfulTime` | CronJob status and details. |
| Service `type`, `clusterIP`, `externalIPs`, `ports`, `selector`, load balancer status | Service details; the pods a Service selects. |
| Ingress class, hosts, backends, TLS, load balancer addresses | Ingress details. |
| PVC phase, storage class, capacity, requested size, access modes, volume | PVC details. |
| HPA `scaleTargetRef`, min, max, current and desired replicas, `lastScaleTime`, metrics, conditions | HPA details. |

**Service, env and version** of an object, first match wins. Pods use their own labels and
annotations; workloads use their own and their pod template's, their own first.

| Opsvorn | Sources, in order |
|---|---|
| service | label `tags.datadoghq.com/service`, annotation `resource.opentelemetry.io/service.name`, labels `app.kubernetes.io/name`, `app`, `k8s-app` |
| env | label `tags.datadoghq.com/env`, annotation `resource.opentelemetry.io/deployment.environment.name`, labels `environment`, `env` |
| version | label `tags.datadoghq.com/version`, annotation `resource.opentelemetry.io/service.version`, labels `app.kubernetes.io/version`, `version`, the first image's tag |

The service links the object to its APM service page.

### Events → logs

Each Kubernetes event becomes one log event in the log store, searchable with
`source:kubernetes`:

| Event | Log field |
|---|---|
| `type` | `status`: `warn` for `Warning`, else `info` |
| `reason`, `note` (`events.k8s.io`) or `message` (core) | `message`: `"<reason>: <message>"`, or the reason alone. Messages are cut at 4,000 characters. |
| `series.lastObservedTime`, else `lastTimestamp`, `eventTime`, `firstTimestamp`, the creation time | `timestamp` (never later than the time it arrives) |
| `regarding` / `involvedObject` | `@k8s.object.kind`, `@k8s.object.name`, `@k8s.object.uid`, `@k8s.object.field_path`; `@k8s.owner.*` and `@k8s.workload.*` (`kind`, `name`) from the inventory |
| `reason`, `type`, `series.count` / `count`, `uid` | `@k8s.event.reason`, `@k8s.event.type`, `@k8s.event.count`, `@k8s.event.uid` |
| `reportingController`, else `reportingComponent`, `source.component` | `@k8s.event.component` |
| `firstTimestamp` (or `eventTime`), when earlier than the timestamp | `@k8s.event.first_timestamp` |
| namespace | `@k8s.namespace.name` |
| | `@k8s.cluster.name` |
| the related object's service and env | `service`, `env` |
| Node events: the node. Pod events: the pod's node, else `source.host` | `host` |

Tags: `k8s.cluster.name`, `k8s.namespace.name`, the object's own tag (`k8s.pod.name`,
`k8s.deployment.name`…), its workload's tag, and `k8s.node.name`. When the object is not in the
inventory, the workload comes from the name (a ReplicaSet's Deployment, a Job's CronJob).

Kubernetes updates a recurring event in place, with a new count and resource version. Each update
is stored as its own log event; the object page shows each event once, with its latest count. The
same update sent twice (a restarted watch, a retried request) is stored once: Opsvorn remembers the
last 100,000 uid and resource version pairs per server process.

### Nodes → hosts

Every node is also a host in **Infrastructure → Hosts** with source `kubernetes`. A node that a
Opsvorn or Datadog agent also reports keeps the agent's details; the node only fills what is missing.

| Node | Host |
|---|---|
| `metadata.name` | name |
| `nodeInfo.osImage`, `operatingSystem`, `architecture`, `kernelVersion` | os, platform, arch, kernel |
| `capacity.cpu`, `capacity.memory` | CPU cores, memory |
| internal IP | IPs |
| `providerID` prefix, region and instance-type labels | cloud provider (`aws`, `gce` → `gcp`, `azure`, `digitalocean`, `linode`, `hcloud` → `hetzner`, `oci` → `oracle`, `ibm`, `openstack`, `vsphere`, `kind`, `k3s`), region, instance type |
| `nodeInfo.kubeletVersion` | agent version `kubelet v1.x` |
| | tags `kube_cluster_name`, `kube_node_role` (from `node-role.kubernetes.io/*` and `kubernetes.io/role`), `availability-zone`, `region`, `instance-type` |

The cluster's distribution comes from its kubelet versions (`-eks-`, `-gke.`, `+k3s`, `+rke2`) and
node labels (`eks.amazonaws.com/`, `cloud.google.com/gke-`, `kubernetes.azure.com/` for AKS,
`node.openshift.io/`, `doks.digitalocean.com/`, `minikube.k8s.io/`, `microk8s.io/`), or the
`kind://` provider id. Its version is the newest kubelet version.

### Metrics → objects

The inventory reads these series. In the OpenTelemetry column the object comes from the resource
attributes (`k8s.node.name`, `k8s.namespace.name`, `k8s.pod.name`, `k8s.container.name`,
`k8s.deployment.name`…); in the Datadog column from the tags (`kube_node` or `host`,
`kube_namespace`, `pod_name`, `kube_container_name`, `kube_deployment`…). Where a field lists two
metrics, the second is a fallback.

| Object | Field | OpenTelemetry (`k8s_cluster`, `kubeletstats`) | Datadog Agent (kubelet, kube-state-metrics core) |
|---|---|---|---|
| node | ready | `k8s.node.condition_ready` | — |
| node | condition | `k8s.node.condition_memory_pressure`<br>`k8s.node.condition_disk_pressure`<br>`k8s.node.condition_pid_pressure`<br>`k8s.node.condition_network_unavailable`<br>`k8s.node.condition` (state in tag `condition`) | `kubernetes_state.node.by_condition` (state in tag `condition`) |
| node | cpu.allocatable | `k8s.node.allocatable_cpu` | `kubernetes_state.node.cpu_allocatable` |
| node | memory.allocatable | `k8s.node.allocatable_memory` | `kubernetes_state.node.memory_allocatable` |
| node | pods.allocatable | `k8s.node.allocatable_pods` | `kubernetes_state.node.pods_allocatable` |
| node | cpu.usage | `k8s.node.cpu.usage`<br>`k8s.node.cpu.utilization` (fallback) | — |
| node | memory.usage | `k8s.node.memory.working_set`<br>`k8s.node.memory.usage` (fallback) | — |
| node | cpu.capacity | — | `kubernetes.cpu.capacity`<br>`kubernetes_state.node.cpu_capacity` |
| node | memory.capacity | — | `kubernetes.memory.capacity`<br>`kubernetes_state.node.memory_capacity` |
| node | schedulable | — | `kubernetes_state.node.status` (state in tag `status`) |
| node | age | — | `kubernetes_state.node.age` |
| pod | phase | `k8s.pod.phase` | `kubernetes_state.pod.status_phase` (state in tag `pod_phase`) |
| pod | statusReason | `k8s.pod.status_reason` | — |
| pod | cpu.usage | `k8s.pod.cpu.usage`<br>`k8s.pod.cpu.utilization` (fallback) | — |
| pod | memory.usage | `k8s.pod.memory.working_set`<br>`k8s.pod.memory.usage` (fallback) | — |
| pod | ready | — | `kubernetes_state.pod.ready` (state in tag `condition`) |
| pod | unschedulable | — | `kubernetes_state.pod.unschedulable` |
| pod | age | — | `kubernetes_state.pod.age` |
| container | restarts | `k8s.container.restarts` | `kubernetes.containers.restarts`<br>`kubernetes_state.container.restarts` |
| container | ready | `k8s.container.ready` | `kubernetes_state.container.ready` |
| container | cpu.limit | `k8s.container.cpu_limit` | `kubernetes.cpu.limits`<br>`kubernetes_state.container.cpu_limit` |
| container | cpu.request | `k8s.container.cpu_request` | `kubernetes.cpu.requests`<br>`kubernetes_state.container.cpu_requested` |
| container | memory.limit | `k8s.container.memory_limit` | `kubernetes.memory.limits`<br>`kubernetes_state.container.memory_limit` |
| container | memory.request | `k8s.container.memory_request` | `kubernetes.memory.requests`<br>`kubernetes_state.container.memory_requested` |
| container | reason | `k8s.container.status.reason` (state in tag `k8s.container.status.reason`) | — |
| container | state | `k8s.container.status.state` (state in tag `k8s.container.status.state`) | — |
| container | cpu.usage | `container.cpu.usage`<br>`container.cpu.utilization` (fallback) | `kubernetes.cpu.usage.total` (ns/s → cores) |
| container | memory.usage | `container.memory.working_set`<br>`container.memory.usage` (fallback) | `kubernetes.memory.working_set`<br>`kubernetes.memory.usage` (fallback) |
| container | running | — | `kubernetes.containers.running`<br>`kubernetes_state.container.running` |
| container | waiting | — | `kubernetes.containers.state.waiting` (state in tag `reason`)<br>`kubernetes_state.container.status_report.count.waiting` (state in tag `reason`) |
| container | terminated | — | `kubernetes.containers.state.terminated` (state in tag `reason`)<br>`kubernetes_state.container.status_report.count.terminated` (state in tag `reason`) |
| container | lastTerminated | — | `kubernetes.containers.last_state.terminated` (state in tag `reason`) |
| deployment | replicas.desired | `k8s.deployment.desired` | `kubernetes_state.deployment.replicas_desired` |
| deployment | replicas.available | `k8s.deployment.available` | `kubernetes_state.deployment.replicas_available` |
| deployment | replicas.current | — | `kubernetes_state.deployment.replicas` |
| deployment | replicas.ready | — | `kubernetes_state.deployment.replicas_ready` |
| deployment | replicas.updated | — | `kubernetes_state.deployment.replicas_updated` |
| deployment | replicas.unavailable | — | `kubernetes_state.deployment.replicas_unavailable` |
| replicaset | replicas.desired | `k8s.replicaset.desired` | `kubernetes_state.replicaset.replicas_desired` |
| replicaset | replicas.available | `k8s.replicaset.available` | — |
| replicaset | replicas.ready | — | `kubernetes_state.replicaset.replicas_ready` |
| statefulset | replicas.desired | `k8s.statefulset.desired_pods` | `kubernetes_state.statefulset.replicas_desired` |
| statefulset | replicas.current | `k8s.statefulset.current_pods` | `kubernetes_state.statefulset.replicas_current` |
| statefulset | replicas.ready | `k8s.statefulset.ready_pods` | `kubernetes_state.statefulset.replicas_ready` |
| statefulset | replicas.updated | `k8s.statefulset.updated_pods` | `kubernetes_state.statefulset.replicas_updated` |
| daemonset | replicas.desired | `k8s.daemonset.desired_scheduled_nodes` | `kubernetes_state.daemonset.desired` |
| daemonset | replicas.current | `k8s.daemonset.current_scheduled_nodes` | `kubernetes_state.daemonset.scheduled` |
| daemonset | replicas.ready | `k8s.daemonset.ready_nodes` | `kubernetes_state.daemonset.ready` |
| daemonset | replicas.misscheduled | `k8s.daemonset.misscheduled_nodes` | `kubernetes_state.daemonset.misscheduled` |
| daemonset | replicas.unavailable | — | `kubernetes_state.daemonset.daemons_unavailable` |
| job | job.active | `k8s.job.active_pods` | — |
| job | job.failed | `k8s.job.failed_pods` | `kubernetes_state.job.failed` |
| job | job.succeeded | `k8s.job.successful_pods` | `kubernetes_state.job.succeeded` |
| job | job.desired | `k8s.job.desired_successful_pods` | — |
| job | job.complete | — | `kubernetes_state.job.completion.succeeded` |
| job | job.failure | — | `kubernetes_state.job.completion.failed` |
| cronjob | cronjob.active | `k8s.cronjob.active_jobs` | — |
| cronjob | cronjob.suspend | — | `kubernetes_state.cronjob.spec_suspend` |
| cronjob | cronjob.sinceSchedule | — | `kubernetes_state.cronjob.duration_since_last_schedule` |
| cronjob | cronjob.sinceSuccess | — | `kubernetes_state.cronjob.duration_since_last_successful` |
| hpa | hpa.min | `k8s.hpa.min_replicas` | `kubernetes_state.hpa.min_replicas` |
| hpa | hpa.max | `k8s.hpa.max_replicas` | `kubernetes_state.hpa.max_replicas` |
| hpa | hpa.current | `k8s.hpa.current_replicas` | `kubernetes_state.hpa.current_replicas` |
| hpa | hpa.desired | `k8s.hpa.desired_replicas` | `kubernetes_state.hpa.desired_replicas` |
| namespace | namespace.phase | `k8s.namespace.phase` | — |
| pvc | pvc.phase | `k8s.persistentvolumeclaim.status.phase` (state in tag `k8s.persistentvolumeclaim.status.phase`) | `kubernetes_state.persistentvolumeclaim.status` (state in tag `phase`) |

`k8s.pod.phase` values: 1 Pending, 2 Running, 3 Succeeded, 4 Failed, 5 Unknown. Metric-derived
objects take service, env and version from the Datadog unified service tags (`service`, `env`,
`version`) on their series.

### Tag keys

Opsvorn matches Kubernetes telemetry by both naming schemes, OpenTelemetry first. The object pages
use these keys to link to logs, traces and metrics, and the metric inventory reads them:

| Field | OpenTelemetry | Datadog |
|---|---|---|
| cluster | `k8s.cluster.name` | `kube_cluster_name` |
| namespace | `k8s.namespace.name` | `kube_namespace` |
| pod | `k8s.pod.name` | `pod_name` |
| pod uid | `k8s.pod.uid` | `pod_uid` |
| node | `k8s.node.name` | `node`, `kube_node` |
| container | `k8s.container.name`, `container.name` | `kube_container_name`, `container_name` |
| deployment | `k8s.deployment.name` | `kube_deployment` |
| replicaset | `k8s.replicaset.name` | `kube_replica_set` |
| statefulset | `k8s.statefulset.name` | `kube_stateful_set` |
| daemonset | `k8s.daemonset.name` | `kube_daemon_set` |
| job | `k8s.job.name` | `kube_job` |
| cronjob | `k8s.cronjob.name` | `kube_cronjob` |
| HPA | `k8s.hpa.name` | `horizontalpodautoscaler`, `kube_hpa` |
| service | `k8s.service.name` | `kube_service` |
| PVC | `k8s.persistentvolumeclaim.name` | `persistentvolumeclaim` |
| image | `container.image.name` | `image_name` |
| image tag | `container.image.tag` | `image_tag` |

For example, a pod's logs link searches
`(k8s.pod.name:web-1 OR pod_name:web-1) (k8s.namespace.name:shop OR kube_namespace:shop)`.

### Telemetry through the collectors

Container logs and application telemetry that pass through the node collector go to the ordinary
OTLP endpoints and are mapped as described in
[Resource attributes](../telemetry/ingest.md#resource-attributes):

| Resource attribute | Opsvorn |
|---|---|
| `service.name`: from the app, else the pod's `tags.datadoghq.com/service`, `app.kubernetes.io/name`, `app` or `k8s-app` label (first match) | service |
| `deployment.environment.name`: from the app, else the pod's `tags.datadoghq.com/env` label | env |
| `service.version`: from the app, else the pod's `tags.datadoghq.com/version` or `app.kubernetes.io/version` label | version |
| `host.name` (the node name) | host |
| `k8s.*`, `container.*`, `cloud.*` and the rest | tags on metrics and logs, resource attributes on spans |
| record severity (container logs: the [parsed level](#container-log-lines)) | status |
| trace and span ids | kept as sent |

### What is dropped

- Most of each object: `managedFields`, environment variables, probes, volumes and the rest of
  `spec` and `status` beyond the fields above. Labels and annotations past their limits.
- `kubectl.kubernetes.io/last-applied-configuration`.
- Secrets and ConfigMaps (never read), and kinds Opsvorn does not keep.
- Watch `BOOKMARK` and `ERROR` records, deleted events, events already stored.
- Container log bookkeeping: `log.file.path`, `logtag`, the file reader's scope name, and
  `log.iostream` on JSON lines.
- `container.image.tag`: the chart does not extract it (the image name and the object's image list
  are kept).
- With `prometheus.enabled`, the scraper's `service.name` on pod metrics, so the pod's metadata
  decides the service.
- New objects past 50,000 per cluster.

## Container log lines

The node collector reads container logs in the docker JSON, containerd and CRI-O formats and joins
the CRI partial lines a runtime splits long lines into. A transform then cleans up each line: it
drops the trailing newline the docker driver keeps, leaves JSON lines without attributes so Opsvorn
parses them like any JSON log (message, level, trace ids, fields), and gives other lines a
severity when they start with a level (`WARN ...`, `[error] ...`,
`2026-12-13 14:43:30 ERROR ...`, logfmt `level=warn ...`, klog `E1213 14:43:30.953 ...`). Lines
that do not match keep no severity. The chart README has the details:
[Container log parsing](../../deploy/helm/opsvorn-k8s/README.md#container-log-parsing). Multi-line
messages such as stack traces are not joined: each line is one log event.

## Status and health

Every object has a status, the word in the explorer's Status column, and a health. Both are worked
out the same way from snapshots and from metrics.

| Health | Shown as | Meaning |
|---|---|---|
| `critical` | Critical | Down or failing: a pod that cannot run, a workload without available replicas, a node that is not ready |
| `warning` | Warning | Degraded or waiting: not ready, pending, partly available, under pressure |
| `ok` | Healthy | Running as intended |
| `neutral` | Done | Finished or idle on purpose: completed pods and Jobs, workloads scaled to zero, suspended CronJobs |

| Kind | Resource, short name | Status | Health |
|---|---|---|---|
| Node | `nodes`, `node` | `Ready`, `NotReady` or `Unknown`, plus `,SchedulingDisabled` when cordoned | critical unless `Ready`; warning under memory, disk or PID pressure, with `NetworkUnavailable`, or when cordoned |
| Pod | `pods`, `pod` | kubectl's STATUS column (below) | below |
| Deployment, StatefulSet, ReplicaSet | `deployments`, `deploy`; `statefulsets`, `sts`; `replicasets`, `rs` | `Stalled` (past its progress deadline), `ScaledDown` (0 desired), `Unavailable` (none available), `Degraded` (some unavailable), `Progressing` (rolling out), `Paused`, `Available`; ReplicaSets also `ReplicaFailure` | critical for `Stalled`, `Unavailable` and `ReplicaFailure`; warning for `Degraded` and for `Progressing` while replicas are missing; neutral for `ScaledDown`; ok otherwise |
| DaemonSet | `daemonsets`, `ds` | As Deployments, and `NoNodes` when no node should run it | As Deployments; `NoNodes` is neutral |
| Job | `jobs`, `job` | `Failed`, `Complete`, `Suspended`, `Pending` (not started), `Running` | critical for `Failed`; neutral for `Complete` and `Suspended`; ok otherwise |
| CronJob | `cronjobs`, `cj` | `Suspended`, `Active` (a Job is running), `Scheduled` | neutral for `Suspended`; ok otherwise |
| Service | `services`, `svc` | Its type (`ClusterIP` when unset); `Pending` for a `LoadBalancer` without an address | ok |
| Ingress | `ingresses`, `ing` | `Ready` once it has a load balancer address, else `Pending` | ok when `Ready`, else neutral |
| PersistentVolumeClaim | `persistentvolumeclaims`, `pvc` | Its phase | ok when `Bound`, critical when `Lost`, else warning |
| Namespace | `namespaces`, `ns` | Its phase | ok when `Active`, else warning |
| HorizontalPodAutoscaler | `horizontalpodautoscalers`, `hpa` | `UnableToScale` (`AbleToScale` is false), `ScalingInactive` (`ScalingActive` is false), `AtMax` (at its maximum), `Active` | ok when `Active`, else warning |

Explorer URLs, the API's `kind` parameter and `kind:` in the search take the kind, its plural, its
singular or its short name, in any case.

**Pods** show what `kubectl get pods` shows. While init containers run: `Init:<reason>`,
`Init:ExitCode:<n>`, `Init:Signal:<n>` or `Init:<done>/<total>` (native sidecars that have started
do not hold it up). Then the reason a container is waiting or terminated (`CrashLoopBackOff`,
`ImagePullBackOff`, `OOMKilled`, `Completed`…), or `ExitCode:<n>` and `Signal:<n>`. `NotReady` when
the pod runs but fails readiness, `Terminating` while it is being deleted (`Unknown` when its node
was lost), otherwise its reason (`Evicted`) or its phase. A pod's health is:

- critical when its status, without `Init:`, is `CrashLoopBackOff`, `ErrImagePull`,
  `ImagePullBackOff`, `InvalidImageName`, `ErrImageNeverPull`, `CreateContainerConfigError`,
  `CreateContainerError`, `RunContainerError`, `ContainerCannotRun`, `StartError`,
  `PreStartHookError`, `PostStartHookError`, `OOMKilled`, `Error`, `DeadlineExceeded`, an exit code
  or a signal, or when the pod failed;
- warning instead for a failed pod of a Job (its Job carries the verdict) and an evicted pod, and
  for any other status that is not `Running` (`Pending`, `ContainerCreating`, `NotReady`,
  `Terminating`…);
- neutral when it completed or succeeded;
- ok when `Running`.

**Restarts.** The Restarts column is the total over the pod's containers since the pod started.
Problems look at recent restarts: Opsvorn moves a baseline forward every 30 minutes, so "recent" is
the last 30 to 60 minutes. A pod first seen when it is less than an hour old counts all of its
restarts; a new uid or a lower count starts over.

## Lifecycle

- **Deleted objects.** A watch `DELETED` marks an object deleted at once. With pulls, an object is
  marked deleted once three pull intervals of its kind have passed without it while newer pulls
  keep arriving. Opsvorn learns the interval from the pulls, so with the chart's 60 s a deleted pod
  goes after 3 to 5 minutes. A metric-derived object is marked deleted when its series stop while
  the rest of its cluster keeps reporting: within a few minutes when other objects of its kind
  still report, otherwise after 10 minutes.
- **Recently terminated.** Deleted objects stay for 24 hours: the overview lists recently
  terminated pods, **Show terminated** in the explorer includes them, and their pages keep working,
  marked deleted. Then they are purged.
- **Silent clusters.** A cluster that stops sending keeps its objects as they were, so a collector
  or network outage does not look like an empty cluster. After 10 minutes without data its card
  says so ("No data from this cluster for more than 10 minutes"); after 7 days the cluster is
  removed with its objects.
- **Removing a cluster.** Admins can remove a cluster from its card's menu (**Remove cluster**) or
  with `DELETE /api/v1/kubernetes/clusters/<name>` (audited). Its objects leave the inventory; its
  logs, metrics and traces are kept. A cluster that still sends data comes back.
- **Cap.** A cluster keeps at most 50,000 objects, live and recently deleted. Past that, new
  objects are dropped (objects already known keep updating) and the cluster card shows
  "N objects over the limit".

### Metrics-only clusters

A cluster that only sends metrics (a Datadog Agent, or a collector without `k8sobjects`) gets its
objects from the [series above](#metrics--objects), through the same status rules, and its card
says "From metrics only". Compared with snapshots:

- There are no Services, Ingresses, annotations or condition messages, and labels only for nodes
  (zone, region, instance type, OS and roles from tags). Pending pods have no scheduler message.
- Owners come from the workload tags on the series, or from the names (a ReplicaSet named
  `<deployment>-<hash>`, a Job named `<cronjob>-<number>`).
- A node without a ready-condition series is taken as ready. A Job is complete or failed from its
  succeeded, failed and active counts (or Datadog's `kubernetes_state.job.completion.*`).
- Cordoned nodes are known only from Datadog's `kubernetes_state.node.status`, and containers
  without a memory limit only when limit series arrive.
- There are no Kubernetes events and no rollout change events, and a stalled rollout looks like
  unavailable replicas.
- Statuses change when the inventory runs (every 60 seconds), from the newest samples, so they
  trail the cluster by up to a minute plus the sender's collection interval.

When a snapshot of a kind arrived in the last 10 minutes, the snapshot is used for that kind and
metrics only add usage. Adding the chart's cluster collector to a Datadog cluster therefore turns
it into a full cluster without changing anything else.

## Problems

Problems are the things in a cluster that need attention. They are worked out from the current
objects whenever a page or the API asks (`apps/server/src/telemetry/kubernetes/problems.ts`), so
they clear by themselves when the object recovers and have no history. Deleted objects,
terminating pods and succeeded pods have none. To be alerted, create a monitor from the object's
**Monitor this** menu ([below](#object-pages)).

| Type | Label | Severity | When |
|---|---|---|---|
| `crashloop` | CrashLoopBackOff | critical | A container is waiting in `CrashLoopBackOff` (except in a failed pod of a Job). The title adds "(OOMKilled)" when the last exit was an out-of-memory kill. |
| `image_pull` | Image pull failing | critical | A container is waiting in `ImagePullBackOff`, `ErrImagePull`, `InvalidImageName`, `ErrImageNeverPull` or `RegistryUnavailable`. |
| `config_error` | Container config error | critical | A container is waiting in `CreateContainerConfigError`, `CreateContainerError`, `RunContainerError`, `PreCreateHookError` or `PostStartHookError`: a missing Secret or ConfigMap key, a bad command. |
| `oom_killed` | OOMKilled | high | A container's last termination, in the past hour, was `OOMKilled`, or exit code 137 without the reason `Error`. |
| `pending` | Pending | high | A pod has been `Pending` for 5 minutes and has none of the problems above. The detail quotes the scheduler (`0/6 nodes are available: 3 Insufficient cpu…`). |
| `restarts` | Restarting | warning | More than 3 recent restarts, unless a container is waiting for one of the reasons above. |
| `memory_near_limit` | Memory near limit | warning | A container's memory working set is at 90% or more of its limit (or the pod's, against the sum of its limits, when there are no per-container limit series). |
| `unavailable` | Unavailable replicas | critical when no replica is available, else high | A Deployment, StatefulSet or DaemonSet has had fewer available replicas than desired for 5 minutes. A rollout past its progress deadline is reported at once, as "Rollout stalled" (high). |
| `job_failed` | Job failed | high | A Job's status is `Failed`. |
| `node_not_ready` | Node not ready | critical | A node is `NotReady` or `Unknown`. |
| `node_pressure` | Node under pressure | high | A node reports memory, disk or PID pressure, or `NetworkUnavailable`. |
| `node_cordoned` | Node cordoned | warning | A node is unschedulable. |
| `hpa_maxed` | Autoscaler at maximum | warning | An HPA's current replicas, and its desired replicas when known, are at its maximum. |
| `pvc_pending` | Volume claim pending | warning | A PVC has been `Pending` for 5 minutes. |
| `no_limits` | No resource limits | info | Containers without a memory limit: in a running pod that no workload owns, in a Deployment, StatefulSet or DaemonSet with replicas, or in a CronJob that is not suspended. |

Each problem has an id (`<type>:<object id>`, plus `:<container>` for container problems), a
title, a detail sentence, the time it started when known, a count where one makes sense (restarts,
missing replicas, failed pods) and links to what helps next: logs around the last restart, the
object's events of the past day, memory usage, a prefilled monitor, the affected pods, node
capacity, the host page or the HPA's target. Lists put the most severe first and, within a
severity, the most recent first.

## Change events

Kubernetes changes are recorded as [change events](../telemetry/events.md) with source
`kubernetes`, so they appear on the Events page, as chart markers and in insights:

| Change | Kind | Title | Recorded |
|---|---|---|---|
| Rollout | `deployment` | `<service> rolled out <version> in <namespace> (<cluster>)`, or `revision <n>` without a new version | When the pod template of a Deployment, StatefulSet or DaemonSet changes (a new image, new environment, `kubectl rollout restart`). The text lists the old and new images, versions, revision and replicas. Snapshots only. |
| Scaling | `infrastructure` | `<target> scaled up from 3 to 6 replicas in <namespace> (<cluster>)` | When an HPA's desired (else current) replicas change, at its `lastScaleTime` when it has one. A `warning` when it reaches its maximum. |
| Node joined | `infrastructure` | `Node <name> joined <cluster>` | When a node appears, except during the cluster's first 10 minutes (its initial inventory). |
| Node left | `infrastructure` | `Node <name> left <cluster>` | When a node is deleted, or stops reporting metrics while the rest of the cluster continues. |

The service, env and version come from the workload (an HPA uses its target's). Events carry the
cluster, namespace and object tags in both naming schemes (`k8s.deployment.name` and
`kube_deployment`…), link to the object page and are de-duplicated, so a restarted collector or two
Opsvorn instances do not record a change twice.

## Kubernetes posture

[Cloud Security](../cloud-security.md) scans each cluster for mistakes an attacker could use:
privileged or host-namespace pods, containers running as root, cluster-admin bindings, wildcard
roles, service account tokens mounted everywhere, namespaces without network policies, secrets in
plain env vars and more (38 rules, mapped to the CIS Kubernetes Benchmark). It reads what the
cluster collector already sends: the pulled pods, workloads, namespaces, services and ingresses,
plus service accounts, roles, cluster roles, role bindings, cluster role bindings, network policies
and replication controllers, which the chart pulls every `objects.postureInterval` (5 minutes) while
`objects.posture` is on (the default). Opsvorn makes no call to the API server.

For each top-level object (a Deployment, not the ReplicaSets and pods it owns; a bare pod; every
RBAC object) Opsvorn keeps the spec in `k8s_manifests`, after removing:

- `status`, `metadata.managedFields` and the `kubectl.kubernetes.io/last-applied-configuration`
  annotation;
- every env var value, except empty ones and references to a secret store (`vault:…`, an AWS
  Secrets Manager ARN…). The name stays, as do `valueFrom` and `envFrom`, so the scan still tells
  a plaintext `PASSWORD` from one read from a Secret;
- the values of secret-looking command-line flags (`--password=…`, `--token …`).

An unchanged object only has its last-seen time refreshed. Objects missing from three pulls of
their kind (once a newer pull arrived) count as deleted, as do those a watch reports deleted; they
are purged with the rest of the cluster's deleted objects. At most 20,000 specs of up to 256 KB are
kept per cluster.

Each cluster whose collector reports RBAC (live ClusterRole specs: every cluster has some) gets a
disabled `k8s:<cluster>` account under **Cloud security → Settings**: enable it to scan on its
schedule, or scan it now. Without `objects.posture` a cluster gets no account, and a scan of an
existing one fails with an error saying so: judged on workloads alone, every namespace would
look like it had no network policies.

## In the app

**Infrastructure → Kubernetes** (`/infrastructure/kubernetes`) has three views: **Overview**,
**Explorer** and **Pod map**. With more than one cluster, a cluster selector narrows all three
(`?cluster=<name>`). Until a cluster reports, the tab shows the Helm install command (with
placeholders for the URL and key) and links to the setup guides.

### Overview

- **Cluster cards**: provider and Kubernetes version, where the data comes from (Objects, Events,
  Metrics), nodes ready, pods running (pending and failed), workloads and namespaces, and CPU and
  memory bars that compare usage, requests and limits with what the nodes can allocate. Badges warn
  about stale clusters and objects over the limit. Admins remove a cluster from the card's menu.
- **Problems**: every problem of the selected clusters, with tabs per severity, each linking to
  its object and to the problem's next steps.
- **Recently terminated pods**: pods deleted in the last 24 hours, with their last status.

### Explorer

`/infrastructure/kubernetes/explore/<resource>` lists objects of one kind: tabs for Pods,
Deployments, StatefulSets, DaemonSets, Jobs (CronJobs and Jobs), Nodes, Services and Namespaces,
and any other kind by URL (`replicasets`, `ingresses`, `persistentvolumeclaims`,
`horizontalpodautoscalers`, or a short name such as `hpa`). Pods show status, name, ready
containers, restarts, CPU and memory against their limits, node, age and, on wide screens, the
image; the other kinds show the columns `kubectl get` would. Above the table: a search box, a
namespace selector, **Problems only**, **Show terminated**, status chips with counts, and removable
chips for the node, workload or health a link filtered on. Every column with a sort control sorts
on the server; restarts, CPU, memory and deletion time sort descending first.

The Namespaces tab sums up each namespace: pods by phase, workloads, problems, CPU and memory. Its
health is the worst of the namespace's own phase, its pods and workloads, and its open problems (a
critical problem makes it critical, any other problem a warning), so a namespace whose pods run
again after an OOM kill still stands out.

The URL keeps the view: `cluster`, `namespace`, `node`, `workload` (`Deployment/checkout`), `q`,
`status` (comma-separated), `health`, `problems=1`, `deleted` (`include` or `only`), `sort` and
`order`.

The search box takes space-separated terms, all of which must match (up to 20):

| Term | Matches |
|---|---|
| `checkout` | Name, namespace, node, image or service containing it; `*` is a wildcard |
| `app:checkout`, `app:check*`, `team:*` | A label, exactly (ignoring case), with wildcards; `key:*` means the label is set |
| `ns:shop`, `namespace:shop` | The namespace |
| `name:web` | A name containing it |
| `node:ip-10-0-1-5*` | The node |
| `status:CrashLoopBackOff`, `health:critical`, `kind:sts` | Status, health, kind |
| `image:redis` | An image containing it |
| `service:checkout` | The service (from the labels above) |
| `-ns:kube-system`, `-app:debug` | Negation |
| `name:"a b"` | Quoted values |

### Pod map

`/infrastructure/kubernetes/map` draws one cell per pod (up to 10,000), grouped by node,
namespace or workload (`group`) and colored (`fill`) by status, CPU (cores in use, from the least
to the busiest pod shown), memory (working set against the limit; gray without a limit) or
restarts in the last hour. It takes a namespace and a text filter (`q`). Hover a cell for its
details; click it to open the pod.

### Object pages

`/infrastructure/kubernetes/<cluster>/<resource>/<namespace>/<name>` (`_` for nodes and
namespaces). A name with a dot, such as an EKS node `ip-10-0-1-23.ec2.internal`, gets one more
segment, `/-`, so the server never takes the page URL for a file name and answers 404. The header
has the status, the object's problems, its owner chain and links:

- **Logs**, **Traces** and **Metrics** for the object (by both tag schemes), **Events** (its
  Kubernetes events of the past day in the log explorer; a workload's include those of its
  ReplicaSets, Jobs and pods), **Host** (the node's host page), and **APM: `<service>`** when the
  object has a service.
- **Monitor this** (responders and up): a new metric monitor prefilled for the object, depending on
  its kind: Node not ready, Container restarts, Memory near limit, Unavailable replicas.

Below: CPU and memory (working set) charts, per pod or per container, with requests and limits;
containers with state, restarts, last termination, usage, requests and limits; the ReplicaSets of
a Deployment, the Jobs of a CronJob, the workloads of a namespace, the pods of a workload, Service
or node; Kubernetes events (all or warnings, each event once with its count); conditions; details
(including **Known from**: objects, events or metrics, and when it was last seen); the Services
that select a pod, the nodes a workload's pods run on; labels and annotations.

### Host pages

Nodes are hosts, so **Infrastructure → Hosts** lists them (source `kubernetes`) and the host page
of a node has a **Kubernetes pods** card with the pods it runs, linking back to the node's object
page.

## API

Under `/api/v1/kubernetes`, with a session or API token. Reads need the viewer role; removing a
cluster needs admin and is audited. Unknown kinds, healths, severities or problem types are `400`.

| Method and path | Parameters | Returns |
|---|---|---|
| `GET /clusters` | | `{clusters}`: name, provider, distribution and version, collector and agent versions, sources, metric schemes, first and last seen, stale, node, pod, workload and namespace counts, problem counts, CPU and memory (usage, requests, limits, allocatable), dropped objects |
| `GET /objects` | `cluster`, `kind` (repeat or comma-separate), `namespace`, `node`, `workload` (`Kind/name`), `q` (the search above, up to 2,000 characters), `status`, `health`, `deleted` (`exclude`, the default, `include` or `only`), `sort` (`status`, `name`, `namespace`, `ready`, `restarts`, `age`, `cpu`, `memory`, `node`, `image`, `deleted`), `order` (`asc` or `desc`), `limit` (default 100, at most 500), `cursor` | `{items, counts, nextCursor}`: one page of objects with usage; `counts` has the total, the counts per status and per health (each ignoring its own filter) and `statusHealth`, the worst health of each status |
| `GET /objects/:id` | | `{object, annotations, ownerChain, children, pods, services, apmServices, hosts, events, problems, links, scheme}`: children and pods up to 200 each, the Services that select it, its Kubernetes events, and the metric scheme its charts use |
| `GET /object` | `cluster`, `kind`, `namespace`, `name` | The same, by name |
| `GET /problems` | `cluster`, `namespace`, `node`, `severity` (`critical`, `high`, `warning`, `info`), `type` | `{problems, counts}`: problems in the order above and counts per cluster and severity |
| `GET /usage` | `cluster`, `kind`, `ids` (up to 100) | `{items}`: current CPU and memory of those objects, and the metric scheme their queries use |
| `GET /namespaces` | `cluster` | `{namespaces}`: status, health, pod counts, workloads, problems, CPU and memory |
| `DELETE /clusters/:name` | | `{ok: true}`; `404` for an unknown cluster |

The shared types (`K8sObject`, `K8sProblem`, `K8sClusterSummary`…) are in
`apps/server/src/shared/kubernetes.ts`.

## Limits and sizing

| Limit | Value |
|---|---|
| Objects per cluster, live and recently deleted | 50,000; new objects beyond it are dropped and counted on the cluster card |
| Labels and annotations per object | 64 labels (values up to 256 characters) and 32 annotations (up to 512); names up to 253 |
| Kubernetes series read per inventory run | 400,000; beyond it the run is partial and does not mark anything deleted |
| Pulled events remembered for de-duplication | The last 100,000, in memory, per server process |
| Explorer and API pages | 500 objects per page, at most 100,000 objects deep (narrow the filters beyond that) |
| Objects examined for problems | 20,000 per request (only unhealthy, restarting or limit-less objects, nodes, HPAs and PVCs are candidates) |
| Usage | Shown while less than 15 minutes old |
| Search terms | 20 |

The inventory and retention loops (`kubernetes.inventory`, `kubernetes.retention`) run every
60 seconds on the leader instance; retention purges old rows every tenth run.

**Measured.** On a busy laptop (Apple silicon, PGlite, other builds running), with the recorded
requests of `otelcol-contrib` 0.167.0 (the [fixtures](#development-and-tests)):

| Request | Records | Protobuf, gzip | JSON, gzip |
|---|---|---|---|
| Object pull (`k8s_objects`) | 32 | 13.3 KB, decoded in 0.85 ms | 11.9 KB, 1.46 ms |
| Kubelet stats | 129 | 2.8 KB, 0.17 ms | 2.9 KB, 0.46 ms |
| Kubernetes events (watch) | 7 | 2.5 KB, 0.09 ms | 2.1 KB, 0.16 ms |
| Container logs | 14 | 2.1 KB, 0.04 ms | 1.9 KB, 0.09 ms |
| Traces | 1 | 0.6 KB, 0.02 ms | 0.6 KB, 0.03 ms |
| `k8s_cluster` metrics | 228 | 5.8 KB, 0.24 ms | 5.6 KB, 0.71 ms |

Replaying the ten protobuf requests through the intake into PGlite took 151 ms for 916 records
(about 6,000 records per second); the object pull took 28 ms. A synthetic snapshot of 5,000 pods
(50 nodes, 100 Deployments, 5,150 objects) took 3.1 seconds to ingest the first time and
0.94 seconds when pulled again unchanged (`kubernetes-store.test.ts` prints both).

**Expected on real clusters** (estimated from those numbers, not measured on one): an object is
about 2 KB of protobuf, 0.4 KB gzipped, so the cluster collector of a 5,000-pod cluster sends about
10 MB a minute before compression and 2 MB after, at the default `objects.interval` of 60 s,
split by its exporter into requests of up to 8 MB. Each Deployment keeps up to 10 old ReplicaSets
(`revisionHistoryLimit`), which are objects too: a cluster with 1,000 Deployments can hold 11,000
ReplicaSets. A longer `objects.interval` sends less but takes longer to notice deleted objects
(three intervals); watched events and metrics are not affected. Postgres is expected to be faster
than PGlite for large snapshots.

## Troubleshooting

Start with the collectors ([Verify](#verify)): their pods, and the exporter errors in their logs.
The chart README has more on
[collector errors](../../deploy/helm/opsvorn-k8s/README.md#troubleshooting).

- **The node collector DaemonSet creates no pods**, and `kubectl -n opsvorn get events` shows a
  `FailedCreate` that mentions `violates PodSecurity`: the namespace enforces the `baseline` or
  `restricted` level, which forbids the host paths and host ports the node collector needs. Label
  it: `kubectl label namespace opsvorn pod-security.kubernetes.io/enforce=privileged` (the plain
  manifests do).
- **`401 Invalid or revoked ingest key`** in the exporter logs: the key is wrong or was revoked.
  **`403 … needs the responder role`**: a personal API key of a viewer; use an ingest key.
- **`413 Request body exceeds N MB`**: requests are larger than `OPSVORN_INTAKE_MAX_BODY_MB`. Lower
  the exporter's `sending_queue.batch.max_size` or raise the limit.
- **`404 /k8s/otlp only accepts Kubernetes objects`**: metrics or traces were sent to `/k8s/otlp`.
  Only the `k8s_objects` pipeline goes there; metrics and traces go to the base URL.
- **The cluster is called `default`**: nothing set `k8s.cluster.name`. Set `cluster.name` in the
  chart, upsert the attribute in your collector, send `X-Opsvorn-Cluster`, or set
  `datadog.clusterName`.
- **One cluster shows up twice**: the Agent and the collector use different names. Use one name
  everywhere.
- **The Kubernetes tab stays empty although logs arrive**: the objects went to `/v1/logs` (they are
  then ordinary logs). Point the `k8s_objects` exporter at `<base URL>/k8s/otlp`.
- **The cluster card says "From metrics only"** although the chart is installed: the cluster
  collector is not running or cannot list objects (`forbidden` in its logs).
- **No CPU or memory**: usage comes from kubelet stats (`metrics.enabled`) or from the Agent's
  kubelet check. Usage older than 15 minutes is not shown.
- **`x509: cannot validate certificate`** from `kubelet_stats` in the node collector logs: the
  kubelet serves a self-signed certificate (kind, minikube and most on-premises clusters). Keep
  `kubeletstats.insecureSkipVerify: true` (the default); set it to `false` only when the kubelets'
  serving certificates are signed by the cluster CA. **`403` on `nodes/stats`**: the node
  collector's ClusterRole is missing (`rbac.create: false` without an equivalent role). **Connection
  refused or timeouts**: the kubelet does not listen on the node's internal IP at port 10250; set
  `kubeletstats.endpoint`.
- **A Datadog cluster without Deployments, Jobs or pod statuses**: the kube-state-metrics core
  check is off (`datadog.kubeStateMetricsCore.enabled`); it runs in the Cluster Agent.
- **Logs, traces or metrics without Kubernetes attributes**: the application sent to an endpoint
  outside the cluster or to another node's collector; or the node collector cannot read pods,
  namespaces or ReplicaSets (`forbidden` in its logs); or the pod is not recognised by its
  connection's IP (a proxy or NAT in between): set `k8s.pod.uid` or `k8s.pod.ip` in
  `OTEL_RESOURCE_ATTRIBUTES` from the downward API.
- **No container logs**: `logs.enabled` is off, the namespace is excluded (`logs.excludeNamespaces`,
  `logs.includeNamespaces`), the runtime writes outside `/var/log/pods` (only very old Docker
  setups), or the lines were written before the collector started (`logs.startAt: end` reads only
  new lines). The docker JSON, containerd and CRI-O file formats are all recognised.
- **Odd container log lines**: see [Container log lines](#container-log-lines). Lines the runtime
  split are joined; stack traces stay one event per line.
- **No Kubernetes events**: `events.enabled` is off, or the cluster collector cannot watch events
  (`forbidden` in its logs). Events from before the collector started are not sent.
- **A deleted pod is still listed**: pulled objects stay for three pull intervals after they
  disappear ([Lifecycle](#lifecycle)).
- **"N objects over the limit"**: the cluster has more than 50,000 objects, counting old
  ReplicaSets and objects deleted in the last day. Lower `revisionHistoryLimit`, or pull fewer
  kinds with your own collector configuration.

## Development and tests

`apps/server/scripts/dev-kubernetes.ts` runs Opsvorn in memory with three simulated clusters
(`dev-kubernetes-sim.ts`): `prod-use1` (EKS, 6 nodes, about 75 pods, with a crash loop, an OOM
kill, a pending pod, a stuck rollout, a cordoned node, an HPA at its maximum and a rollout every
20 minutes), `staging-euw1` (GKE, healthy) and `legacy-dd` (Datadog Agent metrics only). It writes
two hours of history, then sends everything through the real intake endpoints every 15 seconds.

```sh
pnpm build
PORT=4010 pnpm --filter @opsvorn/server exec tsx scripts/dev-kubernetes.ts
# DEV_K8S_EMPTY=1 for a workspace without clusters
```

Sign in as `dev@example.com` / `opsvorn-dev-pass`.

Tests (`apps/server/test/kubernetes-*.test.ts`):

| File | Covers |
|---|---|
| `kubernetes-normalize.test.ts` | Object, status and health rules, owners, events, record decoding |
| `kubernetes-store.test.ts` | Snapshots, watch events, deletions, restarts, the object cap, cluster removal, 5,000 pods |
| `kubernetes-metrics.test.ts` | Objects from OpenTelemetry and Datadog metrics, the inventory loop |
| `kubernetes-problems.test.ts` | Every problem rule, and the change events |
| `kubernetes-api.test.ts` | The intake and the API, end to end |
| `kubernetes-fixtures.test.ts` | Replays the requests recorded from `otelcol-contrib` 0.167.0 |
| `kubernetes-chart.test.ts` | The manifest rendered from the chart (pipelines, endpoints, settings, RBAC, Services) and the install snippets of the guides and examples |

The recorded requests live in `apps/server/test/fixtures/kubernetes/`; its README explains how they
were recorded (a real collector against a fake API server and kubelet) and how to record them
again. `deploy/helm/opsvorn-k8s/ci/check.sh` lints and renders the chart and validates every
rendered collector configuration with `otelcol-contrib` (see the chart README).

## Limitations

- **Not verified against a live cluster.** The chart's collector configurations are validated by
  `otelcol-contrib` 0.167.0 and its requests were recorded from that collector, but against a fake
  API server and kubelet. The Datadog Agent path is tested with series that carry the Agent's
  metric names and tags, not with a live Agent. The OpenTelemetry Operator steps are untested.
- **Metrics-only clusters** have no Services, Ingresses, rollout events or Kubernetes events, and
  fall back to names for owners that no tag names ([Metrics-only clusters](#metrics-only-clusters)).
  A metric-derived Job with failed attempts can show as failed while it is still retrying.
- **Problems have no history**: they are computed on each request. Monitors created with
  **Monitor this** keep their own history.
- **Pulled objects linger** for three pull intervals after deletion (3 to 5 minutes by default).
- **Container logs**: multi-line messages are not joined; levels come from the line patterns of
  [Container log parsing](../../deploy/helm/opsvorn-k8s/README.md#container-log-parsing).
- **The pod map** draws at most 10,000 pods.
- **Pod Security**: the node collector needs a namespace labelled `privileged`.
