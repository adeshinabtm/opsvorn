{{- define "opsvorn.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "opsvorn.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "opsvorn.selector" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "opsvorn.host" -}}
{{- (urlParse .Values.baseUrl).host | splitList ":" | first -}}
{{- end -}}

{{/* A value kept from the Secret of an earlier install, or a new random one. */}}
{{- define "opsvorn.kept" -}}
{{- $old := lookup "v1" "Secret" .root.Release.Namespace (include "opsvorn.fullname" .root) -}}
{{- if .value -}}
{{- .value | b64enc -}}
{{- else if and $old $old.data (hasKey $old.data .key) -}}
{{- index $old.data .key -}}
{{- else -}}
{{- randAlphaNum 48 | b64enc -}}
{{- end -}}
{{- end -}}

{{- define "opsvorn.validate" -}}
{{- if not (regexMatch "^https?://[^/]+$" .Values.baseUrl) -}}
{{- fail "Set baseUrl to the address people will open, without a path, for example --set baseUrl=https://opsvorn.example.com" -}}
{{- end -}}
{{- $sources := 0 -}}
{{- range list .Values.database.url .Values.database.existingSecret .Values.postgresql.enabled -}}
{{- if . }}{{ $sources = add1 $sources }}{{ end -}}
{{- end -}}
{{- if ne (int $sources) 1 -}}
{{- fail "Set exactly one of database.url, database.existingSecret or postgresql.enabled=true" -}}
{{- end -}}
{{- if and (gt (int .Values.replicas) 1) .Values.persistence.enabled (not (has "ReadWriteMany" .Values.persistence.accessModes)) -}}
{{- fail "Several replicas can't share a ReadWriteOnce volume: set persistence.enabled=false, or persistence.accessModes={ReadWriteMany} with a storage class that supports it" -}}
{{- end -}}
{{- end -}}
