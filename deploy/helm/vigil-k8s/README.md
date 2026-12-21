# vigil-k8s

Sends a whole Kubernetes cluster to [Vigil](../../../README.md) with one `helm install`: nodes,
workloads, pods and containers, Kubernetes events, container logs, and the metrics, logs and traces
your applications send, all enriched with pod, workload, namespace and node metadata. Clusters
appear under **Infrastructure → Kubernetes** within a minute.

The chart runs the upstream OpenTelemetry Collector (`otel/opentelemetry-collector-contrib`,
pinned to the chart's `appVersion`). There is no Vigil-specific agent.

```sh
helm upgrade --install vigil-k8s ./deploy/helm/vigil-k8s \
  --namespace vigil --create-namespace \
  --set vigil.endpoint=https://vigil.example.com \
  --set vigil.ingestKey=<VIGIL_INGEST_KEY> \
  --set cluster.name=prod-us-east-1
```

Create the ingest key in Vigil under **Data sources → Ingest keys**. Without Helm, apply
[`deploy/kubernetes/vigil-k8s.yaml`](../../kubernetes/vigil-k8s.yaml): the same chart rendered with
its defaults (see the comment at its top).

## What runs

```
 every node                                              one replica
┌──────────────────────────────────────────────┐        ┌───────────────────────────────────────┐
│ vigil-k8s-node (DaemonSet)                   │        │ vigil-k8s-cluster (Deployment)        │
│                                              │        │                                       │
│  otlp (4317/4318) ◄── your pods              │        │  k8s_cluster  node conditions,        │
│  kubelet_stats    node/pod/container/volume  │        │               allocatable, phases,    │
│  host_metrics     cpu, memory, disk, fs, net │        │               restarts, replicas, HPA │
│  file_log         /var/log/pods/*/*/*.log    │        │  k8s_objects  13 kinds pulled every   │
│  prometheus       (opt-in) annotated pods    │        │               60 s, events watched    │
│        │                                     │        │        │                              │
│  k8s_attributes → resource_detection →       │        │  resource (k8s.cluster.name)          │
│  resource (cluster, node, host.name = node)  │        │        │                 │            │
└────────┼─────────────────────────────────────┘        └────────┼─────────────────┼────────────┘
         │ OTLP/HTTP, gzip, Bearer <ingest key>                  │ metrics         │ objects, events
         ▼                                                       ▼                 ▼
   <endpoint>/v1/{metrics,logs,traces}                 <endpoint>/v1/metrics   <endpoint>/k8s/otlp/v1/logs
```

* **Node collector** (`<release>-node`, DaemonSet, every node including tainted ones). Receives
  OTLP from applications on its node, scrapes the node's kubelet and host, and tails the
  container log files of its node. `k8s_attributes` watches only the pods of its own node and adds
  namespace, pod, workload (deployment, statefulset, daemonset, job, cronjob), container and image
  attributes, and maps `app.kubernetes.io/name|version` and the Datadog unified service tags
  (`tags.datadoghq.com/service|version|env`) to `service.name`, `service.version` and
  `deployment.environment.name`. Attributes the application already set win.
* **Cluster collector** (`<release>-cluster`, Deployment, 1 replica). Reports cluster-wide state
  once: `k8s_cluster` metrics, and the object state (`k8s_objects`, pulled every
  `objects.interval`) plus Kubernetes events (watched) that Vigil's Kubernetes explorer and problem
  detection are built on. Objects and events go to Vigil's Kubernetes intake, `<endpoint>/k8s/otlp`.

Pulled kinds: nodes, namespaces, pods, services, persistentvolumeclaims, deployments, replicasets,
statefulsets, daemonsets, jobs, cronjobs, ingresses, horizontalpodautoscalers. With
`objects.posture` (on by default) the cluster collector also pulls serviceaccounts,
replicationcontrollers, roles, clusterroles, rolebindings, clusterrolebindings and networkpolicies
every `objects.postureInterval`: Vigil keeps the specs of the top-level objects (env values,
secret-looking arguments and status redacted) for Cloud Security's Kubernetes posture scan.

## Values

| Key | Default | |
|---|---|---|
| `vigil.endpoint` | `""` | **Required.** Public URL of Vigil, e.g. `https://vigil.example.com` |
| `vigil.ingestKey` | `""` | **Required** unless `existingSecret` is set. Stored in the Secret `<release>` |
| `vigil.existingSecret` / `existingSecretKey` | `""` / `ingest-key` | A Secret you manage that holds the key |
| `vigil.createSettings` | `true` | Render the settings ConfigMap and the Secret. Off: create them yourself (below) |
| `cluster.name` | `""` | **Required.** How Vigil names this cluster; one name per cluster |
| `metrics.enabled` / `interval` | `true` / `30s` | Kubelet stats, host metrics and `k8s_cluster` metrics |
| `logs.enabled` | `true` | Container log files. `includeNamespaces`, `excludeNamespaces` (lists), `startAt` (`end` or `beginning`) |
| `traces.enabled` | `true` | Accept traces on the node collector's OTLP receiver |
| `events.enabled` | `true` | Watch Kubernetes events |
| `objects.enabled` / `interval` | `true` / `60s` | Pull object state for the explorer |
| `objects.posture` / `postureInterval` | `true` / `5m` | Also pull service accounts, RBAC and network policies for the Kubernetes posture scan (needs `objects.enabled`) |
| `prometheus.enabled` / `interval` | `false` / `30s` | Scrape pods annotated `prometheus.io/scrape: "true"` (`port`, `path`, `scheme` annotations honoured) from the node collector of each pod's node |
| `otlp.enabled` | `true` | OTLP receiver for applications. Metrics and logs applications send flow even when `metrics.enabled` / `logs.enabled` are off |
| `otlp.hostPorts` | `true` | Also listen on each node's IP (`$(HOST_IP):4317/4318`) |
| `otlp.service.headless` / `internalTrafficPolicy` | `false` / `Local` | The `<release>-node` Service (see below) |
| `kubeletstats.insecureSkipVerify` | `true` | Kubelets with self-signed serving certificates (kind, minikube, most on-prem clusters) |
| `kubeletstats.endpoint` | `https://${env:K8S_NODE_IP}:10250` | |
| `hostMetrics.enabled` | `true` | Needs `metrics.enabled` |
| `k8sAttributes.extraLabels` / `extraAnnotations` | `[]` | More pod or namespace labels/annotations to copy, e.g. `{ tag_name: team, key: team, from: pod }` |
| `resourceDetection.detectors` / `timeout` | `[env, eks, ec2, gcp, aks, azure, system]` / `5s` | Cloud metadata. Detectors that do not apply are skipped; `gcp` covers GKE |
| `image.repository` / `tag` / `pullPolicy` | contrib image / `appVersion` / `IfNotPresent` | |
| `imagePullSecrets`, `nameOverride`, `fullnameOverride` | | |
| `nodeCollector.*` | | `enabled`, `resources`, `tolerations` (all taints), `nodeSelector` (linux), `affinity`, `priorityClassName`, `podAnnotations`, `podLabels`, `extraEnv`, `updateStrategy`, `storageDir` (log offsets on the node, `/var/lib/vigil-k8s`) |
| `clusterCollector.*` | | `enabled`, `replicas` (1), `leaderElection.enabled`, `resources`, `tolerations`, `nodeSelector`, `affinity`, `priorityClassName`, `podAnnotations`, `podLabels`, `extraEnv`, `podDisruptionBudget.enabled` |
| `serviceAccount.create` / `annotations` | `true` / `{}` | `<release>-node` and `<release>-cluster` |
| `rbac.create` | `true` | |
| `rbac.nodesProxy` | `false` | Grant `nodes/pods` and `nodes/proxy` (see RBAC) |

Common variations:

```sh
# Next to an existing Datadog Agent: objects and events only
--set nodeCollector.enabled=false --set metrics.enabled=false
# Logs from two namespaces only
--set 'logs.includeNamespaces={shop,payments}'
# Keep the key out of Helm values
kubectl -n vigil create secret generic vigil-ingest --from-literal=ingest-key=<VIGIL_INGEST_KEY>
--set vigil.existingSecret=vigil-ingest
# Two cluster collectors, one active at a time
--set clusterCollector.replicas=2 --set clusterCollector.leaderElection.enabled=true
```

`ci/*-values.yaml` has complete examples.

### Settings without the chart

The collectors read `VIGIL_ENDPOINT` and `K8S_CLUSTER_NAME` from the ConfigMap
`<release>-settings` (keys `endpoint`, `cluster-name`) and `VIGIL_INGEST_KEY` from the Secret
`<release>` (key `ingest-key`). With `vigil.createSettings=false` (what the plain manifests use),
create them yourself; the pods start once both exist:

```sh
kubectl -n vigil create secret generic vigil-k8s --from-literal=ingest-key=<VIGIL_INGEST_KEY>
kubectl -n vigil create configmap vigil-k8s-settings \
  --from-literal=endpoint=https://vigil.example.com --from-literal=cluster-name=prod-us-east-1
```

## Sending application telemetry

Point instrumented pods at the node collector on their own node, which adds the Kubernetes
metadata before forwarding to Vigil. No ingest key is needed in the pods.

```yaml
env:
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    value: http://vigil-k8s-node.vigil.svc.cluster.local:4318
```

or, using the host port, `value: http://$(HOST_IP):4318` with `HOST_IP` from `status.hostIP`.
[`deploy/kubernetes/examples/`](../../kubernetes/examples/) has an example Deployment and an
OpenTelemetry Operator `Instrumentation` that auto-instruments Java, Node.js, Python, .NET and Go.

## RBAC

Read-only, cluster-wide, never Secrets or ConfigMaps.

* **Node collector**: get/list/watch on pods, namespaces and nodes (`k8s_attributes`, the
  `resource_detection` EKS lookup) and replicasets and jobs (workload names); get on `nodes/stats`
  (kubelet stats).
* **Cluster collector**: get/list/watch on what `k8s_cluster` and `k8s_objects` read: nodes,
  namespaces, pods, services, endpoints, events (core and `events.k8s.io`), PVCs, PVs, resource
  quotas, replication controllers, the `apps` and `batch` workloads, ingresses, HPAs. With
  `objects.posture`, also service accounts, roles, cluster roles, role bindings, cluster role
  bindings and network policies (read-only: the posture scan never changes them).
  With leader election, a Role in the release namespace for its Lease.

`nodes/pods` and `nodes/proxy` are **not** granted by default: the kubelet receiver only needs
them for `extra_metadata_labels` and the `*_utilization` metrics, and `nodes/proxy` also allows
running commands in any pod through the kubelet API. `rbac.nodesProxy=true` grants both and turns
on `extra_metadata_labels: [container.id, k8s.volume.type]`.

## Design notes

* **Node Service.** DaemonSet collectors are often exposed with a headless Service, whose name
  resolves to every node's collector. The default here is a ClusterIP Service with
  `internalTrafficPolicy: Local` instead, so `vigil-k8s-node.vigil.svc:4318` always reaches the
  collector on the caller's own node, the only one that knows the caller's pod. The host ports are
  there too, and `otlp.service.headless=true` switches to a headless Service. A Local Service drops
  traffic while its node's collector is not ready (during a rollout of the DaemonSet); SDKs retry.
* **Batching.** The exporters batch by request size (`sending_queue.batch`, 1–8 MB before
  compression, gzip on the wire) instead of using the `batch` processor, which collector 0.167
  deprecates. Vigil accepts 16 MB compressed and 64 MB decompressed per request. The object
  exporter uses a single consumer so watched events arrive in order.
* **Security contexts.** Read-only root filesystem, all capabilities dropped, `RuntimeDefault`
  seccomp. The cluster collector runs as a non-root user. The node collector runs as root only when
  `logs.enabled` (container log files are readable by root only on most nodes); with logs off it
  runs as non-root too. Namespaces enforcing the `baseline` or `restricted` Pod Security level
  reject the node collector (host paths, host ports): label the release namespace
  `pod-security.kubernetes.io/enforce=privileged` (the plain manifests do).
* **`host.name`.** Everything that passes through a node collector gets `host.name` = the node
  name, so pods, containers and their telemetry join the node's host in Vigil.
* **Component names.** Collector 0.167 renamed several components (`kubeletstats` →
  `kubelet_stats`, `k8sobjects` → `k8s_objects`, `filelog` → `file_log`, `hostmetrics` →
  `host_metrics`, `k8sattributes` → `k8s_attributes`, `resourcedetection` → `resource_detection`,
  `otlphttp` → `otlp_http`). The chart uses the new names; the old ones still work as aliases.
* **Upgrades.** Pods restart when their collector config or the rendered settings change
  (checksum annotations). The cluster collector uses the `Recreate` strategy with one replica so
  two never report at once.

## Container log parsing

With `logs.enabled`, the node collector reads `/var/log/pods/<namespace>_<pod>_<uid>/<container>/<restart>.log`
on its node (skipping its own pods, `logs.excludeNamespaces`, and anything outside
`logs.includeNamespaces` when it is set):

1. The `container` operator of `file_log` recognises the docker JSON, containerd and CRI-O
   formats, joins lines the runtime split (CRI partial lines), and takes the namespace, pod, uid,
   container and restart count from the path. `k8s_attributes` then adds the node, the workload,
   the container image, and the service name, version and environment from the pod's labels.
2. `transform/container_logs` touches only records read from files (they carry `log.file.path`):
   * removes the trailing newline the docker driver keeps;
   * on JSON lines (a body starting with `{`) removes `log.iostream`, so Vigil parses the line as
     any JSON log: message, level, trace ids and fields;
   * on other lines sets `severity_text` from the first of these patterns that matches:

     | Pattern | Example | Level |
     |---|---|---|
     | A level word at the start, optionally in brackets, then a space, `:`, `\|` or the end | `WARN heap usage…`, `[ERROR] plugin/errors…`, `FATAL: …` | The word |
     | A date and time, then a level word | `2026-12-13 14:43:25,123 ERROR …`, `2026/12/13 14:43:25 [error] …` | The word |
     | `level=`, `lvl=` or `severity=` among the leading `key=value` pairs (logfmt) | `time=… level=warning msg="disk almost full"` | The value |
     | klog | `E1213 14:43:25.123456 1 reflector.go:158] …` | `I` INFO, `W` WARN, `E` ERROR, `F` FATAL |

     Level words are trace, debug, info, notice, warn, warning, error, err, fatal, panic, crit and
     critical, in any case;
   * removes `logtag`, `log.file.path` and the file reader's scope name.

Lines that merely contain a level word get none: `information about the next release`,
`Errors: 0 of 3 batches failed`, `user said level=error in a chat message`. Multi-line messages
such as stack traces are not joined: each line is one log event. `ci/container-logs.mjs` has the
sample lines and the expected results, and `ci/check.sh` runs them through the real collector.

## Troubleshooting

```sh
kubectl -n vigil get pods -l app.kubernetes.io/instance=vigil-k8s
kubectl -n vigil logs daemonset/vigil-k8s-node --tail=50
kubectl -n vigil logs deployment/vigil-k8s-cluster --tail=50
```

* **The node collector DaemonSet creates no pods**, and `kubectl -n vigil get events` shows
  `FailedCreate` with `violates PodSecurity`: the namespace enforces the `baseline` or `restricted`
  level. Label it `pod-security.kubernetes.io/enforce=privileged` (see Security contexts above).
* **`x509: cannot validate certificate`** from `kubelet_stats`: the kubelet serves a self-signed
  certificate. Keep `kubeletstats.insecureSkipVerify=true` (the default), or set it to false only
  when kubelet serving certificates are signed by the cluster CA.
* **`403 Forbidden` on `nodes/stats`**: `rbac.create=false` without an equivalent ClusterRole.
* **Pods `CreateContainerConfigError`**: the settings ConfigMap or the Secret is missing
  (`vigil.createSettings=false` or the plain manifests).
* **`401` from Vigil** in the exporter logs: wrong or revoked ingest key.
* **Logs without pod metadata or no container logs**: the node's runtime writes somewhere other
  than `/var/log/pods` (very old Docker setups). The container parser handles the docker JSON,
  containerd and CRI-O formats; on Docker nodes `/var/lib/docker/containers` is mounted too.
* **Application telemetry without `k8s.*` attributes**: the app sent to another node's collector
  (headless Service, or an endpoint outside the cluster). Send to the node Service or
  `$(HOST_IP)`.

## Checking the chart

`ci/check.sh` runs `helm lint --strict` and `helm template` with every `ci/*-values.yaml`,
validates each rendered collector config with `otelcol-contrib validate`, checks that invalid
values are rejected, and that `deploy/kubernetes/vigil-k8s.yaml` matches the chart
(`--update-manifest` regenerates it). It then validates every rendered manifest and
`deploy/kubernetes/examples` with `kubeconform -strict` (which downloads the Kubernetes and CRD
schemas, so it needs network access), and runs the sample lines of `ci/container-logs.mjs` through
the real collector's container log pipeline (with `node`). It needs `helm` (3 or 4);
`otelcol-contrib`, `kubeconform` and `node` are skipped with a warning when missing. Set `HELM=`,
`OTELCOL=` or `KUBECONFORM=` for binaries that are not on `PATH`, and `CHECK_OUT=` for where the
rendered files go (default `deploy/helm/vigil-k8s/.vigil-k8s-check`).
