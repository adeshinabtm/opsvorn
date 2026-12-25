#!/usr/bin/env bash
# Opsvorn GitHub Action: sends a deployment marker or JUnit XML test reports to Opsvorn.
# action.yml passes the inputs as OPSVORN_* variables and the runner sets the GITHUB_* ones, so the
# script also runs outside Actions when those are exported. Needs bash 3.2+ and curl; with jq on
# the runner (GitHub-hosted runners have it) deployments from push events carry their commits.
set -uo pipefail

stop() {
  if [ "${OPSVORN_FAIL_ON_ERROR:-false}" = "true" ]; then
    echo "::error title=Opsvorn::$1"
    exit 1
  fi
  echo "::warning title=Opsvorn::$1"
  exit 0
}

# JSON string literal (control characters other than tab and new lines are dropped).
json() {
  local s
  s=$(printf '%s' "$1" | LC_ALL=C tr -d '\001-\010\013\014\016-\037')
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\r'/\\r}
  s=${s//$'\n'/\\n}
  printf '"%s"' "$s"
}

urlencode() {
  local LC_ALL=C
  local s=$1 out='' c i n
  for ((i = 0; i < ${#s}; i++)); do
    c=${s:i:1}
    case $c in
      [a-zA-Z0-9.~_-]) out+=$c ;;
      *)
        printf -v n '%d' "'$c"
        out+=$(printf '%%%02X' $((n & 255)))
        ;;
    esac
  done
  printf '%s' "$out"
}

# post PATH CONTENT_TYPE DATA_ARG: sets $code and $resp (the response body or curl's error).
post() {
  local out rc
  out=$(curl -sS --max-time 60 --retry 2 --retry-delay 2 -w '\n%{http_code}' -X POST "$base$1" \
    -H "Authorization: Bearer $OPSVORN_KEY" -H "Content-Type: $2" -H "User-Agent: opsvorn-github-action/1" \
    --data-binary "$3" 2>&1)
  rc=$?
  if [ $rc -ne 0 ]; then
    code=000
    resp=$(printf '%s' "$out" | sed '$d')
    return 1
  fi
  code=${out##*$'\n'}
  resp=${out%$'\n'*}
  case $code in 2??) return 0 ;; *) return 1 ;; esac
}

[ -n "${OPSVORN_URL:-}" ] || stop 'The "url" input is required'
[ -n "${OPSVORN_KEY:-}" ] || stop 'The "key" input is required (an ingest key from Opsvorn → Data sources → Ingest keys)'
[ -n "${GITHUB_REPOSITORY:-}" ] || stop 'GITHUB_REPOSITORY is not set: run this inside GitHub Actions'

base=${OPSVORN_URL%/}
repo_url="${GITHUB_SERVER_URL:-https://github.com}/$GITHUB_REPOSITORY"
run_url="$repo_url/actions/runs/${GITHUB_RUN_ID:-}"
sha=${GITHUB_SHA:-}
ref=${GITHUB_HEAD_REF:-}
[ -n "$ref" ] || ref=${GITHUB_REF_NAME:-}
service=${OPSVORN_SERVICE:-}
env=${OPSVORN_ENV:-production}
code=''
resp=''

send_deployment() {
  local status=${OPSVORN_STATUS:-success} version=${OPSVORN_VERSION:-} id now p commits=''
  [ -n "$version" ] || version=${sha:0:7}
  id=${OPSVORN_DEPLOYMENT_ID:-}
  [ -n "$id" ] || id="gha-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}-${GITHUB_JOB:-job}-$env"
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)

  p="{\"repository_url\":$(json "$repo_url"),\"env\":$(json "$env"),\"status\":$(json "$status"),\"id\":$(json "$id")"
  [ -z "$service" ] || p+=",\"service\":$(json "$service")"
  [ -z "$version" ] || p+=",\"version\":$(json "$version")"
  [ -z "$sha" ] || p+=",\"sha\":$(json "$sha")"
  [ -z "$ref" ] || p+=",\"ref\":$(json "$ref")"
  p+=",\"url\":$(json "$run_url"),\"author\":$(json "${GITHUB_ACTOR:-}")"
  [ -z "${OPSVORN_DESCRIPTION:-}" ] || p+=",\"description\":$(json "$OPSVORN_DESCRIPTION")"
  [ "${OPSVORN_ROLLBACK:-false}" != "true" ] || p+=',"rollback":true'
  case $status in
    in_progress | running | pending | queued | waiting) p+=",\"started_at\":$(json "$now")" ;;
    *) p+=",\"finished_at\":$(json "$now")" ;;
  esac
  p+=",\"labels\":[\"ci:github-actions\",$(json "workflow:${GITHUB_WORKFLOW:-}")]"
  if [ "${GITHUB_EVENT_NAME:-}" = "push" ] && [ -f "${GITHUB_EVENT_PATH:-}" ] && command -v jq >/dev/null 2>&1; then
    commits=$(jq -c '[.commits[]? | {id, message, timestamp, author: .author.name}] | .[-100:]' "$GITHUB_EVENT_PATH" 2>/dev/null) || commits=''
    [ -z "$commits" ] || [ "$commits" = "[]" ] || p+=",\"commits\":$commits"
  fi
  p+='}'

  echo "deployment-id=$id" >>"${GITHUB_OUTPUT:-/dev/null}"
  if post /intake/v1/deployments application/json "$p"; then
    echo "Opsvorn: recorded the $status deployment of ${service:-$GITHUB_REPOSITORY} $version to $env ($id)"
  else
    stop "Sending the deployment failed (HTTP $code): $resp"
  fi
}

# The files matching glob patterns separated by whitespace, one per line.
matches() {
  local p from cut
  local -a patterns
  shopt -s nullglob
  if shopt -s globstar 2>/dev/null; then
    # Unquoted on purpose: split the patterns and expand each glob.
    for p in $1; do [ ! -f "$p" ] || printf '%s\n' "$p"; done
    return
  fi
  # macOS runners have bash 3.2, where ** matches a single folder. In find's -path, * also matches "/".
  read -r -d '' -a patterns <<<"$1" || true
  for p in "${patterns[@]+"${patterns[@]}"}"; do
    case $p in
      *'**/'*)
        from=${p%%[*?[]*}
        cut=''
        case $from in */*) from=${from%/*} ;; *) from=. p=./$p cut='s,^\./,,' ;; esac
        [ ! -d "${from:-/}" ] || find "${from:-/}" -type f -path "${p//\*\*\//*}" | sed "$cut" | sort
        ;;
      *) for p in $p; do [ ! -f "$p" ] || printf '%s\n' "$p"; done ;;
    esac
  done
}

send_junit() {
  local files=() f g seen job=${OPSVORN_JOB:-${GITHUB_JOB:-}} query total=0 failed=0
  [ -n "${OPSVORN_FILES:-}" ] || stop 'The "files" input is required for event: junit (for example reports/**/*.xml)'
  while IFS= read -r f; do
    seen=''
    for g in "${files[@]+"${files[@]}"}"; do [ "$g" != "$f" ] || seen=1; done
    [ -n "$seen" ] || files+=("$f")
  done < <(matches "${OPSVORN_FILES//,/ }")
  [ ${#files[@]} -gt 0 ] || stop "No JUnit XML files match: $OPSVORN_FILES"

  query="repository_url=$(urlencode "$repo_url")&run_id=$(urlencode "${GITHUB_RUN_ID:-}")"
  [ -z "$sha" ] || query+="&sha=$(urlencode "$sha")"
  [ -z "$ref" ] || query+="&branch=$(urlencode "$ref")"
  [ -z "$job" ] || query+="&job=$(urlencode "$job")"
  [ -z "$service" ] || query+="&service=$(urlencode "$service")"
  for f in "${files[@]}"; do
    total=$((total + 1))
    if post "/intake/v1/ci/junit?$query" application/xml "@$f"; then
      echo "Opsvorn: uploaded $f: $resp"
    else
      failed=$((failed + 1))
      echo "::warning title=Opsvorn::Uploading $f failed (HTTP $code): $resp"
    fi
  done
  [ $failed -eq 0 ] || stop "$failed of $total test reports were not accepted"
}

case ${OPSVORN_EVENT:-deployment} in
  deployment) send_deployment ;;
  junit) send_junit ;;
  *) stop "Unknown event \"${OPSVORN_EVENT}\": use deployment or junit" ;;
esac
