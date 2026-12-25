#!/usr/bin/env bash
# Checks the opsvorn-k8s chart:
#   1. helm lint and helm template with every ci/*-values.yaml
#   2. otelcol-contrib validate on every rendered collector config
#   3. values that must be rejected are rejected
#   4. deploy/kubernetes/opsvorn-k8s.yaml matches the chart
#   5. kubeconform -strict on every rendered manifest and deploy/kubernetes/examples (optional)
#   6. the node collector's container log transform, run by otelcol-contrib on sample log files
#      (ci/container-logs.mjs has the lines and the expected results; needs node)
#
# Usage: deploy/helm/opsvorn-k8s/ci/check.sh [--update-manifest]
#   --update-manifest  regenerate deploy/kubernetes/opsvorn-k8s.yaml instead of comparing it
# Environment:
#   HELM       helm binary (default: helm on PATH, v3 or v4)
#   OTELCOL    otelcol-contrib binary (default: otelcol-contrib on PATH; skipped with a warning if missing)
#   KUBECONFORM  kubeconform binary (default: kubeconform on PATH; skipped with a warning if missing).
#              It downloads Kubernetes and CRD schemas, so it needs network access.
#   CHECK_OUT  where rendered files go (default: deploy/helm/opsvorn-k8s/.opsvorn-k8s-check)
set -euo pipefail

CHART_DIR=$(cd "$(dirname "$0")/.." && pwd)
REPO_DIR=$(cd "$CHART_DIR/../../.." && pwd)
MANIFEST="$REPO_DIR/deploy/kubernetes/opsvorn-k8s.yaml"
HELM=${HELM:-helm}
OTELCOL=${OTELCOL:-otelcol-contrib}
KUBECONFORM=${KUBECONFORM:-kubeconform}
OUT=${CHECK_OUT:-$CHART_DIR/.opsvorn-k8s-check}
RELEASE=opsvorn-k8s
NAMESPACE=opsvorn

update_manifest=0
for arg in "$@"; do
  case "$arg" in
    --update-manifest) update_manifest=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

if ! command -v "$HELM" >/dev/null 2>&1; then
  echo "helm not found (set HELM=/path/to/helm). Install it from https://helm.sh/docs/intro/install/" >&2
  exit 1
fi
validate=1
if ! command -v "$OTELCOL" >/dev/null 2>&1; then
  echo "WARNING: otelcol-contrib not found (set OTELCOL=/path/to/otelcol-contrib): skipping config validation" >&2
  validate=0
fi

conform=1
if ! command -v "$KUBECONFORM" >/dev/null 2>&1; then
  echo "WARNING: kubeconform not found (set KUBECONFORM=/path/to/kubeconform): skipping schema validation" >&2
  conform=0
fi

rm -rf "$OUT"
mkdir -p "$OUT"
failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }

echo "helm: $("$HELM" version --short 2>/dev/null || echo unknown)"
[ "$validate" = 1 ] && echo "otelcol-contrib: $("$OTELCOL" --version 2>/dev/null || echo unknown)"

# Writes each ConfigMap's relay.yaml in a rendered manifest to $2-<configmap name>.yaml
extract_configs() {
  awk -v prefix="$2" '
    /^---/ { name = ""; block = 0; next }
    /^  name: / && name == "" { name = $2 }
    /^  relay.yaml: \|/ { block = 1; file = prefix "-" name ".yaml"; printf "" > file; next }
    block && /^    / { print substr($0, 5) >> file; next }
    block && /^$/ { print "" >> file; next }
    block { block = 0 }
  ' "$1"
}

# Collectors read their settings from the environment. Validation adapts what only exists in a pod:
# serviceAccount auth becomes a kubeconfig that is never contacted, the log offsets directory (a
# hostPath mount) moves under $OUT, and root_path (Linux only) is dropped on other systems.
mkdir -p "$OUT/storage"
patch=(-e 's/auth_type: serviceAccount/auth_type: kubeConfig/' -e "s#directory: /var/lib/otelcol/storage#directory: $OUT/storage#")
[ "$(uname -s)" = Linux ] || patch+=(-e '/root_path: \/hostfs/d')
cat > "$OUT/kubeconfig" <<'EOF'
apiVersion: v1
kind: Config
clusters:
  - name: ci
    cluster: { server: "https://127.0.0.1:6443", insecure-skip-tls-verify: true }
users:
  - name: ci
    user: { token: ci }
contexts:
  - name: ci
    context: { cluster: ci, user: ci }
current-context: ci
EOF

validate_config() {
  local config=$1 patched="${1%.yaml}.validate.yaml"
  sed "${patch[@]}" "$config" > "$patched"
  if ! env KUBECONFIG="$OUT/kubeconfig" MY_POD_IP=127.0.0.1 K8S_NODE_IP=127.0.0.1 K8S_NODE_NAME=ci-node \
    K8S_POD_NAMESPACE=$NAMESPACE K8S_CLUSTER_NAME=ci OPSVORN_ENDPOINT=https://opsvorn.example.com \
    OPSVORN_INGEST_KEY=ci "$OTELCOL" validate --config="$patched" > "${config%.yaml}.validate.log" 2>&1; then
    fail "otelcol-contrib validate $config"
    cat "${config%.yaml}.validate.log" >&2
    return
  fi
  echo "  valid: $(basename "$config")"
}

# Validates every config extracted with prefix $1
validate_all() {
  local count=0 config
  while IFS= read -r config; do
    count=$((count + 1))
    [ "$validate" = 1 ] && validate_config "$config"
  done < <(find "$OUT" -maxdepth 1 -name "$1-*.yaml" ! -name '*.validate.yaml' | sort)
  [ "$count" -gt 0 ] || fail "no collector config rendered ($1)"
}

# 1 + 2: every ci values file
rendered=()
for values in "$CHART_DIR"/ci/*-values.yaml; do
  name=$(basename "$values" -values.yaml)
  echo "== $name"
  if ! "$HELM" lint --strict "$CHART_DIR" -f "$values" > "$OUT/$name.lint.log" 2>&1; then
    fail "helm lint ($name)"
    cat "$OUT/$name.lint.log" >&2
    continue
  fi
  if ! "$HELM" template "$RELEASE" "$CHART_DIR" --namespace "$NAMESPACE" -f "$values" > "$OUT/$name.yaml" 2> "$OUT/$name.template.log"; then
    fail "helm template ($name)"
    cat "$OUT/$name.template.log" >&2
    continue
  fi
  rendered+=("$OUT/$name.yaml")
  extract_configs "$OUT/$name.yaml" "$OUT/$name"
  validate_all "$name"
done

# 3: values that must be rejected
expect_failure() {
  local label=$1 message=$2
  shift 2
  if "$HELM" template "$RELEASE" "$CHART_DIR" --namespace "$NAMESPACE" "$@" > "$OUT/rejected.log" 2>&1; then
    fail "$label: rendered but should have failed"
  elif ! grep -q -- "$message" "$OUT/rejected.log"; then
    fail "$label: failed without the expected message ($message)"
    cat "$OUT/rejected.log" >&2
  else
    echo "  rejected: $label"
  fi
}
echo "== rejected values"
required=(--set opsvorn.endpoint=https://opsvorn.example.com --set opsvorn.ingestKey=vk --set cluster.name=ci)
expect_failure "no endpoint" "opsvorn.endpoint is required" --set opsvorn.ingestKey=vk --set cluster.name=ci
expect_failure "no ingest key" "opsvorn.ingestKey is required" --set opsvorn.endpoint=https://opsvorn.example.com --set cluster.name=ci
expect_failure "no cluster name" "cluster.name is required" --set opsvorn.endpoint=https://opsvorn.example.com --set opsvorn.ingestKey=vk
expect_failure "endpoint without scheme" "must be an http:// or https:// URL" --set opsvorn.endpoint=opsvorn.example.com --set opsvorn.ingestKey=vk --set cluster.name=ci
expect_failure "two cluster collectors without leader election" "needs clusterCollector.leaderElection.enabled" "${required[@]}" --set clusterCollector.replicas=2
expect_failure "empty node collector" "The node collector has nothing to collect" "${required[@]}" \
  --set otlp.enabled=false --set metrics.enabled=false --set logs.enabled=false
expect_failure "empty cluster collector" "The cluster collector has nothing to collect" "${required[@]}" \
  --set metrics.enabled=false --set objects.enabled=false --set events.enabled=false

# 4: the plain manifests are the chart rendered without settings, managed by kubectl
render_manifest() {
  cat <<'EOF'
# Opsvorn Kubernetes collectors as plain manifests: the opsvorn-k8s Helm chart rendered with its default
# values (generated by the chart's ci/check.sh --update-manifest).
#
#   kubectl apply -f https://opsvorn.example.com/install/kubernetes.yaml
#   kubectl -n opsvorn create secret generic opsvorn-k8s --from-literal=ingest-key=<OPSVORN_INGEST_KEY>
#   kubectl -n opsvorn create configmap opsvorn-k8s-settings \
#     --from-literal=endpoint=https://opsvorn.example.com --from-literal=cluster-name=my-cluster
#
# The collectors start once the Secret and the settings ConfigMap exist.
---
apiVersion: v1
kind: Namespace
metadata:
  name: opsvorn
  labels:
    app.kubernetes.io/part-of: opsvorn
    # The node collector reads host paths (container logs, the host root for host metrics)
    pod-security.kubernetes.io/enforce: privileged
EOF
  "$HELM" template "$RELEASE" "$CHART_DIR" --namespace "$NAMESPACE" --set opsvorn.createSettings=false |
    grep -v '^ *helm.sh/chart: ' |
    sed -e 's/app.kubernetes.io\/managed-by: Helm/app.kubernetes.io\/managed-by: kubectl/' |
    # Helm 3 and 4 differ only in blank lines before document separators
    awk '/^$/ { blank++; next } { if ($0 !~ /^---/) for (; blank > 0; blank--) print ""; blank = 0; print }'
}
echo "== $MANIFEST"
render_manifest > "$OUT/opsvorn-k8s.yaml"
if [ "$update_manifest" = 1 ]; then
  mkdir -p "$(dirname "$MANIFEST")"
  cp "$OUT/opsvorn-k8s.yaml" "$MANIFEST"
  echo "  updated"
elif ! diff -u "$MANIFEST" "$OUT/opsvorn-k8s.yaml" > "$OUT/manifest.diff"; then
  fail "deploy/kubernetes/opsvorn-k8s.yaml is out of date: run deploy/helm/opsvorn-k8s/ci/check.sh --update-manifest"
  head -40 "$OUT/manifest.diff" >&2
else
  echo "  up to date"
fi
extract_configs "$OUT/opsvorn-k8s.yaml" "$OUT/manifest"
validate_all manifest

# 5: Kubernetes schemas, unknown fields included. The Instrumentation example uses the CRD catalog.
if [ "$conform" = 1 ]; then
  echo "== kubeconform"
  examples=()
  for f in "$REPO_DIR"/deploy/kubernetes/examples/*.yaml; do
    grep -q '^kind:' "$f" && examples+=("$f")
  done
  mkdir -p "$OUT/kubeconform-cache"
  if ! "$KUBECONFORM" -strict -summary -cache "$OUT/kubeconform-cache" \
      -schema-location default \
      -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
      ${rendered[@]+"${rendered[@]}"} "$OUT/opsvorn-k8s.yaml" ${examples[@]+"${examples[@]}"} > "$OUT/kubeconform.log" 2>&1; then
    fail "kubeconform"
    cat "$OUT/kubeconform.log" >&2
  else
    sed 's/^/  /' "$OUT/kubeconform.log"
  fi
fi

# 6: transform/container_logs on kubelet-style log files: the manifest's file_log receiver and
# transform, a file exporter instead of Opsvorn
component_block() {
  awk -v want="  $2:" '
    $0 == want { on = 1; print; next }
    on && /^(  )?[^ ]/ { exit }
    on { print }
  ' "$1"
}
if [ "$validate" = 1 ]; then
  echo "== container log transform"
  if ! command -v node >/dev/null 2>&1; then
    echo "  WARNING: node not found: skipping"
  else
    work="$OUT/container-logs"
    node_config="$OUT/manifest-opsvorn-k8s-node.yaml"
    mkdir -p "$work"
    node "$CHART_DIR/ci/container-logs.mjs" write "$work"
    {
      echo "receivers:"
      component_block "$node_config" file_log |
        sed -e "s#/var/log/pods/#$work/pods/#g" -e '/storage: file_storage/d' -e 's/start_at: end/start_at: beginning/'
      echo "processors:"
      component_block "$node_config" transform/container_logs
      cat <<EOF
exporters:
  file:
    path: $work/out.json
    flush_interval: 100ms
service:
  telemetry:
    metrics:
      level: none
  pipelines:
    logs:
      receivers: [file_log]
      processors: [transform/container_logs]
      exporters: [file]
EOF
    } > "$work/config.yaml"
    "$OTELCOL" --config="$work/config.yaml" > "$work/otelcol.log" 2>&1 &
    collector=$!
    for _ in $(seq 1 80); do
      ends=$(grep -o 'opsvorn transform check: end of' "$work/out.json" 2>/dev/null | wc -l || true)
      [ "$((ends))" -ge 2 ] && break
      sleep 0.25
    done
    kill "$collector" 2>/dev/null || true
    wait "$collector" 2>/dev/null || true
    if ! node "$CHART_DIR/ci/container-logs.mjs" verify "$work"; then
      fail "container log transform"
      tail -20 "$work/otelcol.log" >&2
    fi
  fi
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed" >&2
  exit 1
fi
echo "All chart checks passed"
