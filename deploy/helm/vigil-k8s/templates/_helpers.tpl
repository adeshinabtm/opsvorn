{{/* Chart name, used in labels. */}}
{{- define "vigil-k8s.name" -}}
{{- .Values.nameOverride | default .Chart.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}

{{/*
Prefix of every object name. With the release name "vigil-k8s" (as in the docs) objects are named
vigil-k8s, vigil-k8s-node, vigil-k8s-cluster and vigil-k8s-settings. Capped at 50 characters so
the longest suffix still fits in 63.
*/}}
{{- define "vigil-k8s.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- $name := include "vigil-k8s.name" . -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "vigil-k8s.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{ include "vigil-k8s.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: vigil
{{- end -}}

{{- define "vigil-k8s.selectorLabels" -}}
app.kubernetes.io/name: {{ include "vigil-k8s.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "vigil-k8s.image" -}}
{{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
{{- end -}}

{{- define "vigil-k8s.settingsName" -}}
{{ include "vigil-k8s.fullname" . }}-settings
{{- end -}}

{{- define "vigil-k8s.secretName" -}}
{{ .Values.vigil.existingSecret | default (include "vigil-k8s.fullname" .) }}
{{- end -}}

{{- define "vigil-k8s.secretKey" -}}
{{ if .Values.vigil.existingSecret }}{{ .Values.vigil.existingSecretKey | default "ingest-key" }}{{ else }}ingest-key{{ end }}
{{- end -}}

{{/* Changes when the settings the chart renders change, so the collectors restart with them. */}}
{{- define "vigil-k8s.settingsChecksum" -}}
{{- $v := .Values.vigil -}}
{{- list ($v.endpoint | default "" | trimSuffix "/") (.Values.cluster.name | default "") ($v.ingestKey | default "") ($v.existingSecret | default "") (include "vigil-k8s.secretKey" .) | toJson | sha256sum -}}
{{- end -}}

{{- define "vigil-k8s.nodeServiceAccount" -}}
{{ include "vigil-k8s.fullname" . }}-node
{{- end -}}

{{- define "vigil-k8s.clusterServiceAccount" -}}
{{ include "vigil-k8s.fullname" . }}-cluster
{{- end -}}

{{/* Fails the render with a readable message when required values are missing. */}}
{{- define "vigil-k8s.validate" -}}
{{- if .Values.vigil.createSettings -}}
{{- if not .Values.vigil.endpoint -}}
{{- fail "\n\nvigil.endpoint is required: the public URL of your Vigil server, e.g. --set vigil.endpoint=https://vigil.example.com" -}}
{{- end -}}
{{- if not (regexMatch "^https?://[^\\s/]+(/[^\\s]*)?$" .Values.vigil.endpoint) -}}
{{- fail (printf "\n\nvigil.endpoint must be an http:// or https:// URL, got %q" .Values.vigil.endpoint) -}}
{{- end -}}
{{- if not .Values.cluster.name -}}
{{- fail "\n\ncluster.name is required: how Vigil names this cluster, e.g. --set cluster.name=prod-us-east-1" -}}
{{- end -}}
{{- if not (regexMatch "^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,252}$" .Values.cluster.name) -}}
{{- fail (printf "\n\ncluster.name may only contain letters, digits and . _ : / @ - (got %q)" .Values.cluster.name) -}}
{{- end -}}
{{- if and (not .Values.vigil.ingestKey) (not .Values.vigil.existingSecret) -}}
{{- fail "\n\nvigil.ingestKey is required (Data sources → Ingest keys), or set vigil.existingSecret to a Secret that holds it" -}}
{{- end -}}
{{- end -}}
{{- if and (gt (int .Values.clusterCollector.replicas) 1) (not .Values.clusterCollector.leaderElection.enabled) -}}
{{- fail "\n\nclusterCollector.replicas > 1 needs clusterCollector.leaderElection.enabled=true, otherwise every replica reports the whole cluster" -}}
{{- end -}}
{{- if not (has .Values.logs.startAt (list "end" "beginning")) -}}
{{- fail "\n\nlogs.startAt must be end or beginning" -}}
{{- end -}}
{{- end -}}

{{/* Environment shared by both collectors: pod identity, node identity and the Vigil settings. */}}
{{- define "vigil-k8s.env" -}}
- name: MY_POD_IP
  valueFrom:
    fieldRef:
      fieldPath: status.podIP
- name: K8S_POD_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
- name: K8S_NODE_NAME
  valueFrom:
    fieldRef:
      fieldPath: spec.nodeName
- name: K8S_NODE_IP
  valueFrom:
    fieldRef:
      fieldPath: status.hostIP
- name: VIGIL_ENDPOINT
  valueFrom:
    configMapKeyRef:
      name: {{ include "vigil-k8s.settingsName" . }}
      key: endpoint
- name: K8S_CLUSTER_NAME
  valueFrom:
    configMapKeyRef:
      name: {{ include "vigil-k8s.settingsName" . }}
      key: cluster-name
- name: VIGIL_INGEST_KEY
  valueFrom:
    secretKeyRef:
      name: {{ include "vigil-k8s.secretName" . }}
      key: {{ include "vigil-k8s.secretKey" . }}
{{- end -}}

{{/* Container security context. Reading /var/log/pods needs root: the files are owned by root. */}}
{{- define "vigil-k8s.securityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- if .root }}
runAsUser: 0
runAsGroup: 0
runAsNonRoot: false
{{- else }}
runAsUser: 10001
runAsGroup: 10001
runAsNonRoot: true
{{- end }}
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* Exporter queue: batches in the exporter (the batch processor is deprecated) and retries. */}}
{{- define "vigil-k8s.exporterQueue" -}}
retry_on_failure:
  enabled: true
  initial_interval: 5s
  max_interval: 30s
  max_elapsed_time: 300s
sending_queue:
  enabled: true
  num_consumers: {{ .consumers }}
  queue_size: 1000
  batch:
    flush_timeout: {{ .flush }}
    # Request size before compression. Vigil accepts up to 64 MB decompressed per request.
    sizer: bytes
    min_size: {{ .min }}
    max_size: {{ .max }}
{{- end -}}
