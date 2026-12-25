#!/usr/bin/env bash
# Checks the opsvorn chart: lint, render every ci/*-values.yaml, refuse invalid values, and validate the result with
# kubeconform when it is installed.
# Environment: HELM and KUBECONFORM name the binaries (default: from PATH).
set -euo pipefail

CHART=$(cd "$(dirname "$0")/.." && pwd)
HELM=${HELM:-helm}
KUBECONFORM=${KUBECONFORM:-kubeconform}
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

for values in "$CHART"/ci/*-values.yaml; do
  name=$(basename "$values" -values.yaml)
  "$HELM" lint --quiet "$CHART" -f "$values"
  "$HELM" template opsvorn "$CHART" -n opsvorn -f "$values" > "$OUT/$name.yaml"
  if command -v "$KUBECONFORM" > /dev/null; then "$KUBECONFORM" -strict -summary "$OUT/$name.yaml"; fi
  echo "ok: $name"
done

refuse() {
  local message=$1 output
  shift
  if output=$("$HELM" template opsvorn "$CHART" "$@" 2>&1); then echo "FAIL: accepted: $*" >&2; exit 1; fi
  if ! grep -qF -- "$message" <<< "$output"; then echo "FAIL: wrong message for $*: $output" >&2; exit 1; fi
  echo "ok: refuses $*"
}
refuse 'Set baseUrl' --set postgresql.enabled=true
refuse 'Set baseUrl' --set postgresql.enabled=true,baseUrl=https://opsvorn.example.com/path
refuse 'Set exactly one of' --set baseUrl=https://opsvorn.example.com
refuse 'Set exactly one of' --set baseUrl=https://opsvorn.example.com,postgresql.enabled=true,database.existingSecret=x
refuse "can't share a ReadWriteOnce volume" --set baseUrl=https://opsvorn.example.com,postgresql.enabled=true,replicas=2
