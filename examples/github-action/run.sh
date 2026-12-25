#!/usr/bin/env bash
# The Opsvorn GitHub Action: validates, plans or applies Opsvorn configuration with opsvornctl.
#
# action.yml passes every input as an environment variable and never interpolates ${{ }} into this
# script, so branch names, pull request titles and commit messages cannot inject shell code.
# Written for bash 3.2 or newer (GitHub runners, macOS, GitLab images).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${RUNNER_TEMP:-$PWD}/opsvorn-action"
mkdir -p "$work" && chmod 700 "$work" 2>/dev/null || true
export NO_COLOR=1

path="${INPUT_PATH:-opsvorn}"
export OPSVORN_URL="${INPUT_URL:-${OPSVORN_URL:-}}"
export OPSVORN_TOKEN="${INPUT_TOKEN:-${OPSVORN_TOKEN:-}}"
mode="${INPUT_MODE:-auto}"
event="${GITHUB_EVENT_NAME:-}"

lower() { printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]'; }
truthy() { case "$(lower "${1:-}")" in true | yes | on | 1) return 0 ;; *) return 1 ;; esac; }
annotate() { printf '::%s title=Opsvorn::%s\n' "$1" "$(printf '%s' "$2" | sed -e 's/%/%25/g' | tr '\n' ' ')"; }

is_pr=false
case "$event" in pull_request | pull_request_target) is_pr=true ;; esac

mode="$(lower "$mode")"
if [ "$mode" = auto ]; then
  if [ "$event" = push ] && [ "${GITHUB_REF:-}" = "refs/heads/${DEFAULT_BRANCH:-main}" ]; then mode=apply; else mode=plan; fi
fi
case "$mode" in
  validate | plan | apply) ;;
  *)
    annotate error "mode must be auto, validate, plan or apply (got \"${INPUT_MODE:-}\")"
    exit 1
    ;;
esac

changes=false
code=0
summary_file=""

finish() {
  if [ -n "$summary_file" ] && [ -s "$summary_file" ]; then
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      { cat "$summary_file"; printf '\n\n'; } >> "$GITHUB_STEP_SUMMARY"
    fi
    if [ "$is_pr" = true ] && truthy "${INPUT_COMMENT:-true}" && [ -n "${GITHUB_TOKEN:-}" ]; then
      node "$here/comment.mjs" --file "$summary_file" --marker "<!-- opsvorn-plan: ${path//--/-} -->" ||
        annotate warning "Could not comment on the pull request; the plan is in the job summary"
    fi
  fi
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    {
      echo "mode=$mode"
      echo "changes=$changes"
      echo "exit-code=$code"
      echo "summary-file=$summary_file"
    } >> "$GITHUB_OUTPUT"
  fi
  exit "$1"
}

# Markdown for a step that failed before opsvornctl could write its own: the headline and the log.
failure_markdown() {
  printf '### ❌ %s\n\n```text\n' "$1"
  sed -e 's/```/` ` `/g' "$2" | head -c 60000
  printf '\n```\n'
}

# ---------------------------------------------------------------- opsvornctl

cli="${INPUT_OPSVORNCTL:-}"
if [ -z "$cli" ]; then
  if [ -f "$here/../../tools/opsvornctl/opsvornctl.mjs" ]; then
    cli="$here/../../tools/opsvornctl/opsvornctl.mjs"
  elif [ -n "${OPSVORN_URL:-}" ]; then
    # A copy of this action without the Opsvorn repository: download the CLI and its schema from the server.
    base="${OPSVORN_URL%/}"
    base="${base%/api/v1}/api/v1/gitops/cli"
    mkdir -p "$work/cli"
    if ! curl -fsSL --retry 2 -o "$work/cli/opsvornctl.mjs" "$base/opsvornctl.mjs" || ! curl -fsSL --retry 2 -o "$work/cli/schema.json" "$base/schema.json"; then
      annotate error "Could not download opsvornctl from $base"
      exit 1
    fi
    cli="$work/cli/opsvornctl.mjs"
  else
    annotate error "opsvornctl.mjs was not found next to the action: set the opsvornctl input, or the url input to download it from Opsvorn"
    exit 1
  fi
fi
if ! command -v node > /dev/null 2>&1; then
  annotate error "Node.js 18 or newer is needed (add actions/setup-node, or set the node-version input)"
  exit 1
fi

args=("$path")
if [ -n "${INPUT_VARS:-}" ]; then
  (umask 077 && printf '%s\n' "$INPUT_VARS" > "$work/vars.env")
  args+=(--var-file "$work/vars.env")
fi

# ---------------------------------------------------------------- 1. validate (offline, needs no secrets)

echo "::group::opsvornctl validate $path"
node "$cli" validate "${args[@]}" > "$work/validate.txt" 2>&1
code=$?
cat "$work/validate.txt"
echo "::endgroup::"
if [ "$code" -ne 0 ]; then
  summary_file="$work/summary.md"
  failure_markdown "Opsvorn: the configuration in \`$path\` is invalid" "$work/validate.txt" > "$summary_file"
  annotate error "The configuration in $path is invalid (see the log or the job summary)"
  finish 1
fi

online=true
if [ -z "${OPSVORN_URL:-}" ] || [ -z "${OPSVORN_TOKEN:-}" ]; then online=false; fi

if [ "$mode" = validate ] || { [ "$mode" = plan ] && [ "$online" = false ]; }; then
  summary_file="$work/summary.md"
  {
    printf '### ✅ Opsvorn: the configuration in `%s` is valid\n\n' "$path"
    grep -v '^$' "$work/validate.txt" | sed -e 's/^/    /'
    if [ "$mode" = plan ]; then
      printf '\nNot planned: the url or token input is empty (pull requests from forks get no secrets).\n'
    fi
  } > "$summary_file"
  if [ "$mode" = plan ]; then
    annotate warning "The url or token input is empty, so the configuration was only validated offline"
  fi
  finish 0
fi

if [ "$online" = false ]; then
  annotate error "mode $mode needs the url and token inputs"
  finish 1
fi

# ---------------------------------------------------------------- 2. plan or apply

run_args=("${args[@]}")
if truthy "${INPUT_PRUNE:-false}"; then run_args+=(--prune); fi
if [ -n "${PR_HEAD_SHA:-}" ]; then run_args+=(--commit "$PR_HEAD_SHA"); fi
if [ -n "${HEAD_COMMIT_MESSAGE:-}" ]; then run_args+=(--message "$HEAD_COMMIT_MESSAGE"); fi

summary_file="$work/$mode.md"
rm -f "$summary_file"
if [ "$mode" = plan ]; then
  save=--no-save
  if truthy "${INPUT_SAVE_PLAN:-false}"; then save=--save; fi
  echo "::group::opsvornctl plan $path"
  node "$cli" plan "${run_args[@]}" "$save" --detailed-exitcode -o markdown --out "$summary_file" 2> "$work/stderr.txt"
  code=$?
else
  echo "::group::opsvornctl apply $path"
  node "$cli" apply "${run_args[@]}" --yes -o markdown --out "$summary_file" 2> "$work/stderr.txt"
  code=$?
fi
cat "$work/stderr.txt" >&2
[ -s "$summary_file" ] && cat "$summary_file"
echo "::endgroup::"

if [ ! -s "$summary_file" ]; then
  failure_markdown "Opsvorn $mode failed" "$work/stderr.txt" > "$summary_file"
fi

if [ "$mode" = plan ]; then
  case "$code" in
    0) finish 0 ;;
    2)
      changes=true
      finish 0
      ;;
    *)
      annotate error "opsvornctl plan failed (exit $code); see the log or the job summary"
      finish 1
      ;;
  esac
fi

if [ "$code" -eq 0 ]; then
  grep -Eq 'Opsvorn apply: no changes' "$summary_file" || changes=true
  finish 0
fi
annotate error "opsvornctl apply failed (exit $code); see the log or the job summary"
finish 1
