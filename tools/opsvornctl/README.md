# opsvornctl

The command-line client for Opsvorn configuration as code: validate, diff, plan and apply YAML
documents, export what already exists, watch for drift, run Git sources, import from Grafana, Prometheus,
Datadog, Dynatrace, New Relic, Splunk and Uptime Kuma, and check builds and deployments against the quality gates. It
is one file with **no dependencies**: anything with Node.js 18 or later runs it.

```console
$ opsvornctl plan opsvorn/
Opsvorn will make these changes:

  ~ Monitor/checkout-api-uptime "Checkout API uptime"  monitors/checkout-api.yaml #1
      ~ failureThreshold: 2 → 3
  + Monitor/checkout-api-latency "Checkout API p99 latency"  monitors/checkout-api.yaml #2
      + name: "Checkout API p99 latency"
      + type: "apm"
      + severity: "high"
      …

Plan: 1 to create, 1 to update, 0 to delete, 14 unchanged.
Saved plan 5f3c9a1e-…. Apply it with "opsvornctl apply --plan 5f3c9a1e".
```

The document format, every resource kind and the server side are described in
[docs/config-as-code.md](../../docs/config-as-code.md).

## Install

Every Opsvorn server hosts the CLI and the schema it was built with:

```sh
curl -fsSLO https://opsvorn.example.com/api/v1/gitops/cli/opsvornctl.mjs
curl -fsSLO https://opsvorn.example.com/api/v1/gitops/cli/schema.json
node opsvornctl.mjs login --url https://opsvorn.example.com
```

Keep `schema.json` next to `opsvornctl.mjs`: offline validation reads it. From a checkout of this
repository, run `node tools/opsvornctl/opsvornctl.mjs` directly. For an `opsvornctl` command, add an alias
or a wrapper on your `PATH`:

```sh
alias opsvornctl='node ~/bin/opsvornctl.mjs'
```

`GET /api/v1/gitops/cli` describes the download (version, files and an install line); the web app
shows the same under **Config as code → CLI**.

## Quick start

```sh
opsvornctl login --url https://opsvorn.example.com     # asks for your email and password
opsvornctl export -d opsvorn/                          # what exists today, one file per kind
opsvornctl validate opsvorn/                           # offline: syntax, schema, names, envRef values
opsvornctl plan opsvorn/                               # what would change; stored for review
opsvornctl apply opsvorn/                              # shows the plan and asks before changing anything
```

Exporting and then planning the result shows no changes, so an existing Opsvorn can move to code one
kind at a time. Applied resources are *managed by code*: the web app shows where each one comes from,
and changes made outside of code show up as drift (`opsvornctl drift`).

## Commands

| Group | Command | What it does |
|---|---|---|
| Configuration as code | `validate [PATH…]` | Check files against the schema (offline; `--online` lets the server check references and secrets too) |
| | `diff [PATH…]` | Show what an apply would change; exit 2 when there are changes |
| | `plan [PATH…]` | Plan the files and store the plan for review (`--no-save` only shows it) |
| | `apply [PATH…]` / `apply --plan ID` | Apply files, or exactly the plan that was reviewed |
| | `export [KIND…]` | Write live resources as YAML (`-d DIR`, `--out FILE`, `--tar FILE`, `--managed`, `--source NAME`) |
| | `get [KIND [NAME…]]` | List resources with their config-as-code state, or print one as YAML |
| | `delete KIND NAME` | Delete a resource (`--force` for one a Git source manages; admins) |
| | `secrets [list\|set\|delete]` | Manage the stored secrets that documents reference (admins) |
| | `kinds` | List the resource kinds (`--offline` uses the bundled schema) |
| | `schema [KIND]` | Print the JSON Schema of documents for editors and CI |
| Sources and history | `drift` | Show resources changed outside of code (`--check` checks now); exit 2 when drifted |
| | `sources [NAME]` | List Git sources, or show one |
| | `sync NAME` | Sync a Git source now (`--force` plans again at the same commit) |
| | `plans [list\|show\|apply\|discard]` | Work with stored plans; ids can be shortened |
| Migration and scanning | `import grafana PATH…` | Convert Grafana dashboards and alert rules to documents (or read them with `--from URL`) |
| | `import prometheus PATH…` | Convert Prometheus, Mimir and Loki alerting rules (or read them with `--from URL`) |
| | `import uptime-kuma FILE` | Convert an Uptime Kuma backup |
| | `import datadog PATH…` | Convert Datadog dashboards, monitors and synthetic tests (or read them with `--api`) |
| | `import dynatrace PATH…` | Convert Dynatrace alerts, dashboards and synthetic monitors (or read them with `--from URL`) |
| | `import newrelic PATH…` | Convert New Relic alert conditions, dashboards and synthetic monitors (or read them with `--api`) |
| | `import splunk PATH…` | Convert Splunk alerts and dashboards (or read them with `--from URL`) |
| | `iac-scan [PATH…]` | Send Terraform, Kubernetes and Dockerfiles to the posture scanner (`--fail-on SEVERITY`) |
| Continuous integration | `junit [PATH…]` | Send the test results of a build (JUnit XML); finds the reports by itself |
| | `coverage [PATH…]` | Send code coverage reports of a build; finds them by itself (`--flag unit` keeps kinds apart) |
| | `gate` | Check a commit, or a deployment with `--stage deployment`, against the quality gates; exit 1 when it fails |
| Account | `login` / `logout` | Save an API key in a profile; logout revokes it |
| | `whoami` | Show the account and server in use |
| | `profiles [list\|use\|delete]` | Keep several servers side by side |
| Other | `version`, `help [COMMAND]` | |

`opsvornctl help COMMAND` lists every option of a command with examples.

### Files and variables

Commands that read documents take files and directories as arguments or with `-f` (repeatable;
`-` reads stdin). Directories are read recursively for `*.yaml`, `*.yml` and `*.json`, skipping
hidden entries and `node_modules`; a file can hold several documents separated by `---`.

Values that differ between environments use `envRef` in the documents and come from:

- `--var NAME=VALUE` (repeatable) or `--var-file FILE` (`NAME=VALUE` lines or a JSON object);
- `OPSVORN_VAR_<NAME>` environment variables;
- the variables of a Git source, when the server syncs it.

`--expand-env` additionally replaces `${VAR}` and `${VAR:-default}` in the files before they are
sent, for setups that template their files with the shell environment.

### Plans and applies

- `plan` stores the plan on the server, where it can be reviewed in **Config as code → Plans** and
  approved or discarded. `apply --plan ID` applies exactly what was planned; a resource that changed
  since it was planned is skipped and reported, never overwritten.
- `--prune` deletes resources that this configuration manages but that are no longer in the files,
  only for the kinds the files contain. `--prune-kinds Monitor,SLO` prunes exactly those kinds.
- Resources a Git source manages are left alone unless you pass `--take-over`.
- `--commit`, `--ref`, `--message` and `--author` are recorded with the plan. In GitHub Actions they
  default to `GITHUB_SHA`, `GITHUB_HEAD_REF`/`GITHUB_REF_NAME` and `GITHUB_ACTOR`.
- `-o markdown --out plan.md` renders a plan or apply for pull request comments and job summaries;
  `-o json` is meant for scripts.

## Configuration

| Global option | Environment | Description |
|---|---|---|
| `--url URL` | `OPSVORN_URL` | Opsvorn server address |
| `--token KEY` | `OPSVORN_TOKEN` | API key |
| | `OPSVORN_INGEST_KEY` | Ingest key; enough for `junit` and `coverage` |
| `-p, --profile NAME` | `OPSVORN_PROFILE` | Profile in the config file |
| `--config FILE` | `OPSVORN_CONFIG` | Config file (default `~/.config/opsvorn/config.json`) |
| `--color` / `--no-color` | `NO_COLOR` | Force colored output on or off |
| `--timeout SECONDS` | | Request timeout (default 120) |
| `--debug` | | Print HTTP requests and responses to stderr (method, path and status; never the key) |

Options win over environment variables, which win over the profile. A profile's key is only sent to
the server it was issued by: `--url` pointing elsewhere needs its own key.

`opsvornctl login` with an email and password creates an API key for this machine, named
`opsvornctl (user@host)`, and saves only the key; the password is never stored. `--role` gives the key
a lower role than yours. `login --token KEY` (or `--token-stdin`) saves an existing key instead. The
config file is written with owner-only permissions (0600) and can hold several profiles:

```sh
opsvornctl login --url https://staging.opsvorn.example.com -p staging
opsvornctl profiles use staging
opsvornctl -p prod drift
opsvornctl logout -p staging            # revokes the key on the server, then forgets it
```

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success; for `diff`, `plan --detailed-exitcode` and `drift`: nothing to change |
| 1 | Error, invalid configuration, a failed apply, an `iac-scan` finding at or above `--fail-on`, or a `gate` that failed |
| 2 | Changes found (`diff`, `plan --detailed-exitcode`) or drift found (`drift`) |

## Continuous integration

The GitHub Action in [examples/github-action](../../examples/github-action) validates and plans every
pull request (the plan is posted as a comment) and applies on pushes to the default branch. It is a
thin wrapper around these commands, which work in any CI system:

```sh
node opsvornctl.mjs validate opsvorn/                       # offline, safe for forks
node opsvornctl.mjs plan opsvorn/ -o markdown --out plan.md --detailed-exitcode --no-save
node opsvornctl.mjs apply opsvorn/ --yes --prune            # on the main branch
```

Give CI its own API key with the lowest role that works: `viewer` can validate and plan; `responder`
can apply monitors, SLOs, maintenance windows and dashboards; users, schedules, escalation policies,
services, notification channels, status pages, log pipelines, cloud accounts and stored secrets need
`admin`. `opsvornctl kinds` lists the role each kind needs.

`opsvornctl junit`, `opsvornctl coverage` and `opsvornctl gate` take the commit, branch and pull request
from the CI system or from git, and need a `responder` key. The first two find the reports that the build
wrote and leave out files that are checked in. How gates work:
[docs/quality-gates.md](../../docs/quality-gates.md).

## Editor support

`opsvornctl schema > opsvorn.schema.json` writes the JSON Schema of every kind. Editors that use the YAML
language server validate and complete documents with this first line:

```yaml
# yaml-language-server: $schema=https://opsvorn.example.com/api/v1/gitops/schema/all.json
```

## Importers

```sh
opsvornctl import grafana dashboards/ --out opsvorn/grafana.yaml
opsvornctl import prometheus rules/ --channel-map severity:critical=pager --out opsvorn/alerts.yaml
opsvornctl import uptime-kuma kuma-backup.json --out opsvorn/imported.yaml
opsvornctl import datadog dashboards/ monitors.json --channel-map slack-ops=ops-slack --out opsvorn/datadog.yaml
```

Importers only convert: they print documents and a list of things to review, and never apply
anything. Credentials found in the input become `secretRef` references; `--store-secrets` (admins)
stores their values in Opsvorn.

opsvornctl can also read from the tool itself: `import grafana --from URL` with `GRAFANA_TOKEN`,
`import prometheus --from URL` (with `PROMETHEUS_TOKEN` if the server needs a bearer token),
`import dynatrace --from URL` with `DYNATRACE_TOKEN` and `DYNATRACE_PLATFORM_TOKEN`, `import splunk --from
URL` with `SPLUNK_TOKEN`, `import datadog --api` with `DD_API_KEY` and `DD_APP_KEY`, and `import newrelic
--api` with `NEW_RELIC_API_KEY`. Those keys are sent only to that tool, never to Opsvorn. [Moving from another tool](../../docs/migrating.md) lists what is converted.

## Development

- `opsvornctl.mjs` uses only Node.js built-ins. Its YAML reader covers what configuration files use
  (block and flow collections, block scalars, anchors and aliases, comments); the server parses the
  original text again with a full YAML library, so anything unusual is still checked there.
- `schema.json` is generated from the kinds registered on the server. Regenerate it after changing a
  kind:

  ```sh
  cd apps/server && UPDATE_SCHEMA=1 OPSVORN_TEST_WORKERS=2 pnpm exec vitest run test/gitops-core.test.ts
  ```

  The same test fails when the bundled file is out of date.
- End-to-end tests run the CLI and the GitHub Action against an in-process server:
  `apps/server/test/gitops-cli.test.ts`.
- The server serves this directory at `/api/v1/gitops/cli/*`; `OPSVORNCTL_PATH` points it at
  another copy of `opsvornctl.mjs`.
