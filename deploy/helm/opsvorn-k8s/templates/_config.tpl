{{/*
Collector configurations. Component names follow otelcol-contrib 0.167 (kubelet_stats, k8s_objects,
file_log, host_metrics, k8s_attributes, resource_detection, otlp_http). Batching happens in the
exporters' sending queues: the batch processor is deprecated.
*/}}

{{- define "opsvorn-k8s.nodeFlags" -}}
{{- $v := .Values -}}
{{- $f := dict "otlp" $v.otlp.enabled "metrics" $v.metrics.enabled "logs" $v.logs.enabled -}}
{{- $_ := set $f "traces" (and $v.otlp.enabled $v.traces.enabled) -}}
{{- $_ := set $f "host" (and $v.metrics.enabled $v.hostMetrics.enabled) -}}
{{- $_ := set $f "prometheus" $v.prometheus.enabled -}}
{{- $_ := set $f "any" (or $v.otlp.enabled $v.metrics.enabled $v.logs.enabled $v.prometheus.enabled) -}}
{{- toJson $f -}}
{{- end -}}

{{- define "opsvorn-k8s.clusterFlags" -}}
{{- $v := .Values -}}
{{- $f := dict "metrics" $v.metrics.enabled "objects" $v.objects.enabled "events" $v.events.enabled "le" $v.clusterCollector.leaderElection.enabled -}}
{{- $_ := set $f "posture" (and $v.objects.enabled $v.objects.posture) -}}
{{- $_ := set $f "any" (or $v.metrics.enabled $v.objects.enabled $v.events.enabled) -}}
{{- toJson $f -}}
{{- end -}}

{{- define "opsvorn-k8s.nodeConfig" -}}
{{- $v := .Values -}}
{{- $f := include "opsvorn-k8s.nodeFlags" . | fromJson -}}
{{- $fullname := include "opsvorn-k8s.fullname" . -}}
{{- $processors := list "memory_limiter" "k8s_attributes" "resource_detection" "resource/opsvorn" -}}
extensions:
  health_check:
    endpoint: ${env:MY_POD_IP}:13133
{{- if $f.logs }}
  # Remembers how far each log file was read, across collector restarts
  file_storage:
    directory: /var/lib/otelcol/storage
    timeout: 2s
{{- end }}

receivers:
{{- if $f.otlp }}
  # Applications on this node send OTLP here (gRPC 4317, HTTP 4318)
  otlp:
    protocols:
      grpc:
        endpoint: ${env:MY_POD_IP}:4317
      http:
        endpoint: ${env:MY_POD_IP}:4318
{{- end }}
{{- if $f.metrics }}
  # Node, pod, container and volume usage from this node's kubelet
  kubelet_stats:
    auth_type: serviceAccount
    endpoint: {{ $v.kubeletstats.endpoint }}
    insecure_skip_verify: {{ $v.kubeletstats.insecureSkipVerify }}
    collection_interval: {{ $v.metrics.interval }}
    metric_groups: [node, pod, container, volume]
{{- if $v.rbac.nodesProxy }}
    extra_metadata_labels: [container.id, k8s.volume.type]
{{- end }}
{{- end }}
{{- if $f.host }}
  # The node itself, read through the host root mounted at /hostfs
  host_metrics:
    root_path: /hostfs
    collection_interval: {{ $v.metrics.interval }}
    scrapers:
      cpu: {}
      load: {}
      memory: {}
      disk: {}
      network: {}
      filesystem:
        exclude_fs_types:
          match_type: strict
          fs_types: [autofs, binfmt_misc, bpf, cgroup, cgroup2, configfs, debugfs, devpts, devtmpfs, fusectl, hugetlbfs, iso9660, mqueue, nsfs, overlay, proc, procfs, pstore, rpc_pipefs, securityfs, selinuxfs, squashfs, sysfs, tmpfs, tracefs]
        exclude_mount_points:
          match_type: regexp
          mount_points: ['^/(dev|proc|sys|run|snap|var/lib/docker|var/lib/kubelet|var/lib/containerd)(/|$)']
{{- end }}
{{- if $f.logs }}
  # Container logs. The container operator parses the docker, containerd and CRI-O formats and
  # reads namespace, pod, uid, container and restart count from the file path.
  file_log:
    include:
{{- if $v.logs.includeNamespaces }}
{{- range $v.logs.includeNamespaces }}
      - /var/log/pods/{{ . }}_*/*/*.log
{{- end }}
{{- else }}
      - /var/log/pods/*/*/*.log
{{- end }}
    exclude:
      # The collectors' own logs
      - /var/log/pods/{{ $.Release.Namespace }}_{{ $fullname }}-*_*/*/*.log
{{- range $v.logs.excludeNamespaces }}
      - /var/log/pods/{{ . }}_*/*/*.log
{{- end }}
    start_at: {{ $v.logs.startAt }}
    include_file_path: true
    include_file_name: false
    storage: file_storage
    retry_on_failure:
      enabled: true
    operators:
      - type: container
        id: container-parser
{{- end }}
{{- if $f.prometheus }}
  # Pods on this node annotated prometheus.io/scrape: "true"
  prometheus/pods:
    config:
      scrape_configs:
        - job_name: kubernetes-pods
          scrape_interval: {{ $v.prometheus.interval }}
          kubernetes_sd_configs:
            - role: pod
              selectors:
                - role: pod
                  field: spec.nodeName=${env:K8S_NODE_NAME}
          relabel_configs:
            - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scrape]
              regex: "true"
              action: keep
            - source_labels: [__meta_kubernetes_pod_phase]
              regex: Pending|Succeeded|Failed
              action: drop
            - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_scheme]
              regex: (https?)
              target_label: __scheme__
            - source_labels: [__meta_kubernetes_pod_annotation_prometheus_io_path]
              regex: (.+)
              target_label: __metrics_path__
            - source_labels: [__meta_kubernetes_pod_ip, __meta_kubernetes_pod_annotation_prometheus_io_port]
              regex: ([^:]+);(\d+)
              replacement: $$1:$$2
              target_label: __address__
            - source_labels: [__meta_kubernetes_pod_ip, __meta_kubernetes_pod_annotation_prometheus_io_port]
              regex: (.*:.*);(\d+)
              replacement: '[$$1]:$$2'
              target_label: __address__
            - source_labels: [__meta_kubernetes_namespace]
              target_label: opsvorn_k8s_namespace
            - source_labels: [__meta_kubernetes_pod_name]
              target_label: opsvorn_k8s_pod
{{- end }}

processors:
  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
    spike_limit_percentage: 25
{{- if $f.prometheus }}
  # Turns the scrape target's pod into resource attributes, so k8s_attributes can add the workload
  # and service metadata (the job name is not a service name)
  transform/prometheus:
    error_mode: ignore
    metric_statements:
      - context: datapoint
        statements:
          - set(resource.attributes["k8s.namespace.name"], datapoint.attributes["opsvorn_k8s_namespace"]) where datapoint.attributes["opsvorn_k8s_namespace"] != nil
          - set(resource.attributes["k8s.pod.name"], datapoint.attributes["opsvorn_k8s_pod"]) where datapoint.attributes["opsvorn_k8s_pod"] != nil
          - delete_key(datapoint.attributes, "opsvorn_k8s_namespace")
          - delete_key(datapoint.attributes, "opsvorn_k8s_pod")
      - context: resource
        statements:
          - delete_key(resource.attributes, "service.name") where resource.attributes["k8s.pod.name"] != nil
{{- end }}
{{- if $f.logs }}
  # Container log lines only (the file reader sets log.file.path; OTLP logs are left alone). Drops
  # the reader's bookkeeping (pod, container and restart count are resource attributes already; its
  # scope name would become an attribute of every line) and the docker driver's trailing newline.
  # JSON lines keep no attributes, so Opsvorn parses them like any JSON log (message, level, trace
  # ids, fields). Other lines get their severity from a leading level: "WARN ...", "[error] ...",
  # "2026-12-13 14:43:30 ERROR ...", logfmt "level=warn ..." or klog "E1213 14:43:30.953 ...".
  transform/container_logs:
    error_mode: silent
    log_statements:
      - context: scope
        conditions:
          - IsMatch(scope.name, "/receiver/filelogreceiver$")
        statements:
          - set(scope.name, "")
          - set(scope.version, "")
      - context: log
        conditions:
          - log.attributes["log.file.path"] != nil
        statements:
          - 'replace_pattern(log.body, "\\r?\\n$", "") where IsString(log.body)'
          - 'delete_key(log.attributes, "log.iostream") where IsString(log.body) and IsMatch(log.body, "^\\s*\\{")'
          - 'merge_maps(log.cache, ExtractPatterns(log.body, "^\\s*\\[?(?P<level>(?i:trace|debug|info|notice|warn|warning|error|err|fatal|panic|crit|critical))\\]?(?:[\\s:|]|$)"), "insert") where IsString(log.body)'
          - 'merge_maps(log.cache, ExtractPatterns(log.body, "^\\s*\\[?\\d{4}[-/]\\d{2}[-/]\\d{2}[T ][\\d:.,]+(?:Z|[+-]\\d{2}:?\\d{2})?\\]?\\s+\\[?(?P<level>(?i:trace|debug|info|notice|warn|warning|error|err|fatal|panic|crit|critical))\\]?(?:[\\s:|]|$)"), "insert") where IsString(log.body) and log.cache["level"] == nil'
          - 'merge_maps(log.cache, ExtractPatterns(log.body, "^\\s*(?:[\\w.]+=\\S*\\s+)*?(?i:level|lvl|severity)=\\W?(?P<level>[A-Za-z]+)"), "insert") where IsString(log.body) and log.cache["level"] == nil'
          - 'merge_maps(log.cache, ExtractPatterns(log.body, "^(?P<klog>[IWEF])\\d{4} \\d{2}:\\d{2}:\\d{2}"), "insert") where IsString(log.body) and log.cache["level"] == nil'
          - set(log.severity_text, log.cache["level"]) where log.cache["level"] != nil
          - set(log.severity_text, "INFO") where log.cache["klog"] == "I"
          - set(log.severity_text, "WARN") where log.cache["klog"] == "W"
          - set(log.severity_text, "ERROR") where log.cache["klog"] == "E"
          - set(log.severity_text, "FATAL") where log.cache["klog"] == "F"
          - delete_key(log.attributes, "logtag")
          - delete_key(log.attributes, "log.file.path")
{{- end }}
  # Pod, workload and container metadata for everything that passes through this collector. Only
  # pods on this node are watched. Attributes the application already set (service.name...) win.
  k8s_attributes:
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
      # Later rules win: Datadog unified service tags override app.kubernetes.io labels, which override
      # the app and k8s-app labels (the same order Opsvorn uses for the objects themselves)
      labels:
        - tag_name: service.name
          key: k8s-app
          from: pod
        - tag_name: service.name
          key: app
          from: pod
        - tag_name: service.name
          key: app.kubernetes.io/name
          from: pod
        - tag_name: service.version
          key: app.kubernetes.io/version
          from: pod
        - tag_name: service.name
          key: tags.datadoghq.com/service
          from: pod
        - tag_name: service.version
          key: tags.datadoghq.com/version
          from: pod
        - tag_name: deployment.environment.name
          key: tags.datadoghq.com/env
          from: pod
{{- with $v.k8sAttributes.extraLabels }}
{{ toYaml . | indent 8 }}
{{- end }}
{{- with $v.k8sAttributes.extraAnnotations }}
      annotations:
{{ toYaml . | indent 8 }}
{{- end }}
    pod_association:
      - sources:
          - from: resource_attribute
            name: k8s.pod.uid
      - sources:
          - from: resource_attribute
            name: k8s.pod.name
          - from: resource_attribute
            name: k8s.namespace.name
      - sources:
          - from: resource_attribute
            name: k8s.pod.ip
      - sources:
          - from: connection
  # Cloud metadata (region, zone, instance type). Detectors that do not apply are skipped.
  resource_detection:
    detectors: {{ toJson $v.resourceDetection.detectors }}
    timeout: {{ $v.resourceDetection.timeout }}
    override: false
{{- if has "eks" $v.resourceDetection.detectors }}
    eks:
      node_from_env_var: K8S_NODE_NAME
{{- end }}
{{- if has "system" $v.resourceDetection.detectors }}
    # os.type. host.name is replaced by the node name below; no DNS lookups.
    system:
      hostname_sources: [os]
{{- end }}
  resource/opsvorn:
    attributes:
      - key: k8s.cluster.name
        value: ${env:K8S_CLUSTER_NAME}
        action: upsert
      - key: k8s.node.name
        value: ${env:K8S_NODE_NAME}
        action: insert
      # In Opsvorn, the host of anything running on a node is the node
      - key: host.name
        value: ${env:K8S_NODE_NAME}
        action: upsert

exporters:
  otlp_http/opsvorn:
    endpoint: ${env:OPSVORN_ENDPOINT}
    headers:
      Authorization: Bearer ${env:OPSVORN_INGEST_KEY}
    compression: gzip
    timeout: 30s
{{ include "opsvorn-k8s.exporterQueue" (dict "flush" "5s" "min" 1048576 "max" 8388608 "consumers" 4) | indent 4 }}

service:
  extensions: [health_check{{ if $f.logs }}, file_storage{{ end }}]
  telemetry:
    logs:
      level: info
  pipelines:
{{- $mr := list -}}
{{- if $f.otlp }}{{ $mr = append $mr "otlp" }}{{ end -}}
{{- if $f.metrics }}{{ $mr = append $mr "kubelet_stats" }}{{ end -}}
{{- if $f.host }}{{ $mr = append $mr "host_metrics" }}{{ end -}}
{{- if $mr }}
    metrics:
      receivers: {{ toJson $mr }}
      processors: {{ toJson $processors }}
      exporters: [otlp_http/opsvorn]
{{- end }}
{{- if $f.prometheus }}
    metrics/prometheus:
      receivers: [prometheus/pods]
      processors: [memory_limiter, transform/prometheus, k8s_attributes, resource_detection, resource/opsvorn]
      exporters: [otlp_http/opsvorn]
{{- end }}
{{- $lr := list -}}
{{- if $f.otlp }}{{ $lr = append $lr "otlp" }}{{ end -}}
{{- if $f.logs }}{{ $lr = append $lr "file_log" }}{{ end -}}
{{- $lp := $processors -}}
{{- if $f.logs }}{{ $lp = concat (list "memory_limiter" "transform/container_logs") (rest $processors) }}{{ end -}}
{{- if $lr }}
    logs:
      receivers: {{ toJson $lr }}
      processors: {{ toJson $lp }}
      exporters: [otlp_http/opsvorn]
{{- end }}
{{- if $f.traces }}
    traces:
      receivers: [otlp]
      processors: {{ toJson $processors }}
      exporters: [otlp_http/opsvorn]
{{- end }}
{{- end -}}

{{- define "opsvorn-k8s.clusterConfig" -}}
{{- $v := .Values -}}
{{- $f := include "opsvorn-k8s.clusterFlags" . | fromJson -}}
{{- $interval := $v.objects.interval -}}
{{- $fullname := include "opsvorn-k8s.fullname" . -}}
extensions:
  health_check:
    endpoint: ${env:MY_POD_IP}:13133
{{- if $f.le }}
  # Only the replica holding the lease runs the receivers
  k8s_leader_elector:
    auth_type: serviceAccount
    lease_name: {{ $fullname }}-cluster
    lease_namespace: ${env:K8S_POD_NAMESPACE}
{{- end }}

receivers:
{{- if $f.metrics }}
  # Cluster state as metrics: node conditions and allocatable, pod phases, container restarts and
  # reasons, requests and limits, workload replicas, HPAs, PVC phases
  k8s_cluster:
    auth_type: serviceAccount
    collection_interval: {{ $v.metrics.interval }}
    node_conditions_to_report: [Ready, MemoryPressure, DiskPressure, PIDPressure, NetworkUnavailable]
    allocatable_types_to_report: [cpu, memory, pods, ephemeral-storage]
{{- if $f.le }}
    k8s_leader_elector: k8s_leader_elector
{{- end }}
    metrics:
      k8s.container.status.reason:
        enabled: true
      k8s.container.status.state:
        enabled: true
      k8s.pod.status_reason:
        enabled: true
      k8s.persistentvolumeclaim.status.phase:
        enabled: true
    resource_attributes:
      k8s.container.status.last_terminated_reason:
        enabled: true
      k8s.kubelet.version:
        enabled: true
      container.runtime:
        enabled: true
      container.runtime.version:
        enabled: true
      os.type:
        enabled: true
      os.description:
        enabled: true
      k8s.pod.qos_class:
        enabled: true
      k8s.hpa.scaletargetref.kind:
        enabled: true
      k8s.hpa.scaletargetref.name:
        enabled: true
{{- end }}
{{- if or $f.objects $f.events }}
  # Object state for the Kubernetes explorer (pulled) and Kubernetes events (watched)
  k8s_objects:
    auth_type: serviceAccount
{{- if $f.le }}
    k8s_leader_elector: k8s_leader_elector
{{- end }}
    objects:
{{- if $f.objects }}
{{- range list (list "nodes" "") (list "namespaces" "") (list "pods" "") (list "services" "") (list "persistentvolumeclaims" "") (list "deployments" "apps") (list "replicasets" "apps") (list "statefulsets" "apps") (list "daemonsets" "apps") (list "jobs" "batch") (list "cronjobs" "batch") (list "ingresses" "networking.k8s.io") (list "horizontalpodautoscalers" "autoscaling") }}
      - name: {{ index . 0 }}
{{- if index . 1 }}
        group: {{ index . 1 }}
{{- end }}
        mode: pull
        interval: {{ $interval }}
{{- end }}
{{- end }}
{{- if $f.posture }}
      # Specs for Cloud Security's Kubernetes posture scan
{{- range list (list "serviceaccounts" "") (list "replicationcontrollers" "") (list "roles" "rbac.authorization.k8s.io") (list "clusterroles" "rbac.authorization.k8s.io") (list "rolebindings" "rbac.authorization.k8s.io") (list "clusterrolebindings" "rbac.authorization.k8s.io") (list "networkpolicies" "networking.k8s.io") }}
      - name: {{ index . 0 }}
{{- if index . 1 }}
        group: {{ index . 1 }}
{{- end }}
        mode: pull
        interval: {{ $v.objects.postureInterval }}
{{- end }}
{{- end }}
{{- if $f.events }}
      - name: events
        group: events.k8s.io
        mode: watch
        exclude_watch_type: [DELETED]
{{- end }}
{{- end }}

processors:
  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
    spike_limit_percentage: 25
  resource/opsvorn:
    attributes:
      - key: k8s.cluster.name
        value: ${env:K8S_CLUSTER_NAME}
        action: upsert

exporters:
{{- if $f.metrics }}
  otlp_http/opsvorn:
    endpoint: ${env:OPSVORN_ENDPOINT}
    headers:
      Authorization: Bearer ${env:OPSVORN_INGEST_KEY}
    compression: gzip
    timeout: 30s
{{ include "opsvorn-k8s.exporterQueue" (dict "flush" "5s" "min" 1048576 "max" 8388608 "consumers" 4) | indent 4 }}
{{- end }}
{{- if or $f.objects $f.events }}
  # Objects and events go to Opsvorn's Kubernetes intake (otlp_http appends /v1/logs). One consumer
  # keeps watch events in order.
  otlp_http/opsvorn-k8s:
    endpoint: ${env:OPSVORN_ENDPOINT}/k8s/otlp
    headers:
      Authorization: Bearer ${env:OPSVORN_INGEST_KEY}
    compression: gzip
    timeout: 60s
{{ include "opsvorn-k8s.exporterQueue" (dict "flush" "2s" "min" 524288 "max" 8388608 "consumers" 1) | indent 4 }}
{{- end }}

service:
  extensions: [health_check{{ if $f.le }}, k8s_leader_elector{{ end }}]
  telemetry:
    logs:
      level: info
  pipelines:
{{- if $f.metrics }}
    metrics:
      receivers: [k8s_cluster]
      processors: [memory_limiter, resource/opsvorn]
      exporters: [otlp_http/opsvorn]
{{- end }}
{{- if or $f.objects $f.events }}
    logs/objects:
      receivers: [k8s_objects]
      processors: [memory_limiter, resource/opsvorn]
      exporters: [otlp_http/opsvorn-k8s]
{{- end }}
{{- end -}}
