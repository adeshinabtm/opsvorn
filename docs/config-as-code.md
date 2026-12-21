# Configuration as code

Everything you set up in Opsvorn can live in Git as YAML: users, on-call schedules, escalation
policies, services, notification channels, monitors, SLOs, maintenance windows, status pages,
dashboards, log pipelines and cloud accounts. You review a change like code. The **plan** shows
exactly what will change, field by field. The **apply** makes the change through Opsvorn's own API,
so roles, validation and the audit log work the same as in the web app.

There are three ways to use it, and they work together:

- **`vigilctl`**, a one-file CLI with no dependencies, for laptops and CI. See
  [tools/vigilctl/README.md](../tools/vigilctl/README.md).
- **Git sources**: Opsvorn pulls a GitHub repository, an HTTPS tarball or a server directory on a
  schedule or a webhook. It then applies the files, or waits for someone to approve the plan.
- **The GitHub Action**: posts the plan as a pull request comment and applies on merge. See
  [examples/github-action/README.md](../examples/github-action/README.md).

Resources that code manages are marked in the web app with where they come from. Opsvorn checks them
for **drift**, meaning changes made outside of code. It can report drift, notify about it, page on
it, or revert it.

| Piece | Where |
|---|---|
| Resource-kind registry and the built-in kinds | `apps/server/src/gitops/registry.ts`, `gitops/kinds/*.ts` |
| Parsing, plans and applies, three-way diffs, matching and adoption | `gitops/documents.ts`, `gitops/engine.ts`, `gitops/plans.ts` |
| `envRef` and `secretRef`, and the stored secrets | `gitops/secrets.ts` |
| Git sources (GitHub, HTTPS, directory), webhooks and sync | `gitops/sources.ts`, `gitops/tar.ts` |
| Drift detection and reactions | `gitops/drift.ts`, `gitops/managed.ts` |
| Export | `gitops/export.ts` |
| JSON Schema and OpenAPI 3.1 | `gitops/schema.ts`, `gitops/openapi.ts` |
| Importers (Uptime Kuma, Datadog) | `gitops/importers/*.ts` |
| Background loops (sync, drift, housekeeping) | `gitops/runtime.ts` |
| HTTP API (`/api/v1/gitops/*`, `/api/v1/openapi.json`) | `apps/server/src/api/gitops.ts` |
| Tables `gitops_sources`, `gitops_plans`, `gitops_bindings`, `gitops_secrets` | `apps/server/src/db/schema.ts` (`// ---- gitops`) |
| Web UI (`/config-as-code`) and the "managed by code" banner | `apps/web/src/pages/config-as-code/`, `apps/web/src/components/ManagedByCode.tsx` |
| CLI and its bundled schema | `tools/vigilctl/vigilctl.mjs`, `tools/vigilctl/schema.json` |
| GitHub Action | `examples/github-action/` |
| A complete example repository | `examples/vigil-config/` |
| Tests | `apps/server/test/gitops-*.test.ts` |
| Dev data | `apps/server/scripts/demo-gitops.ts`, `scripts/dev-gitops.ts` |

## Quick start

From a laptop:

```sh
mkdir -p ~/bin && cd ~/bin
curl -fsSLO https://opsvorn.example.com/api/v1/gitops/cli/vigilctl.mjs
curl -fsSLO https://opsvorn.example.com/api/v1/gitops/cli/schema.json   # keep it next to vigilctl.mjs
alias vigilctl='node ~/bin/vigilctl.mjs'
cd ~/work                                        # wherever the configuration should live

vigilctl login --url https://opsvorn.example.com   # creates an API key for this machine
vigilctl export -d vigil/                        # what exists today, one file per kind
vigilctl plan vigil/                             # no changes: export → plan is a round trip
$EDITOR vigil/monitors.yaml
vigilctl plan vigil/                             # the field-by-field diff
vigilctl apply vigil/                            # shows the plan again and asks first
```

From Git:

1. Push the files to a repository. `examples/vigil-config/` is a complete starting point.
2. In Opsvorn, open **Config as code → Sources → Add source**. Pick GitHub, then enter
   `owner/name`, the branch and the folder, plus a token for private repositories.
3. Click **Test**. It fetches the files and validates them without changing anything.
4. Save, then click **Sync now**. With **Apply automatically** off, the plan waits under **Plans**
   for an admin to approve it.
5. Optionally, add the webhook URL shown on the source to the repository so that every push syncs
   at once.

## Documents

Every resource is a document in the familiar four-part shape:

```yaml
apiVersion: vigil.dev/v1
kind: Monitor
metadata:
  name: checkout-api-uptime        # the document's identity; other documents refer to it
  labels: { team: checkout }       # free-form; stored with the binding, shown in the UI
  annotations:
    vigil.dev/id: 7b0c…            # optional: pins the document to an existing resource id
spec:
  name: Checkout API uptime        # the resource itself, as the API would take it
  type: http
  config: { url: https://checkout.example.com/healthz }
```

- **`metadata.name`** is 1 to 253 letters, digits, `.`, `_`, `@` or `-`. It must start and end
  with a letter or digit, and be unique per kind. It is the identity code uses for the resource.
  The display name in `spec` can change freely.
- A file can hold several documents separated by `---`. A top-level YAML array works too, as does
  `kind: List` with `items:`. JSON files are read the same way.
- Directories are read recursively for `*.yaml`, `*.yml` and `*.json`. Hidden files and folders and
  `node_modules` are skipped. Documents with a different `apiVersion`, for example Kubernetes
  manifests in the same repository, are skipped with a warning.
- Specs are strict: a field the kind doesn't have is an error, such as
  `Unrecognized key: "intervalSecs"` or `layers.0: Unrecognized key: "rotation"`, so a typo in a
  spec field never passes silently. The exception is the inside of `config`. A monitor's `config`
  is checked with its type's own schema, which ignores keys it doesn't know, so check the plan to
  confirm that a config change shows up. Notification channel and cloud account `config` is checked
  by their APIs when it's applied.
- **Only the top-level `spec` fields a document lists are managed.** A field you leave out gets the
  default on create and keeps its current value on update, and drift detection ignores it. Removing
  a field from a document stops managing that field; it doesn't reset it. To clear a value, set it
  to an empty value the schema allows (`[]`, `""` or `null`).

### Editor support

Point the YAML language server at the schema of your server, or at the copy that ships with the CLI:

```yaml
# yaml-language-server: $schema=https://opsvorn.example.com/api/v1/gitops/schema/all.json
```

`GET /api/v1/gitops/schema/all.json` is one JSON Schema (draft 2020-12) for every kind, and
`/gitops/schema/<Kind>.json` covers a single kind. Both are public, so editors and CI can fetch
them without a key. Each kind has a description and an example, fields carry descriptions, and any
string value may be a `secretRef` or an `envRef` instead.

## Resource kinds

| Kind | `vigilctl` name | Identity (`nameField`) | Depends on | Write role |
|---|---|---|---|---|
| `User` | `users` | `email` | | admin |
| `Schedule` | `schedules` | `name` | User | admin |
| `NotificationChannel` | `channels` | `name` | | admin |
| `EscalationPolicy` | `escalation-policies` | `name` | User, Schedule, NotificationChannel | admin |
| `Service` | `services` | `name` | EscalationPolicy | admin |
| `Monitor` | `monitors` | `name` | Service, NotificationChannel, Monitor | responder |
| `SLO` | `slos` | `name` | Monitor, Service | responder |
| `MaintenanceWindow` | `maintenance` | `title` | Monitor | responder |
| `StatusPage` | `status-pages` | `slug` | Monitor | admin |
| `Dashboard` | `dashboards` | `title` | SLO, Service | responder |
| `LogPipeline` | `log-pipelines` | `name` | | admin |
| `CloudAccount` | `cloud-accounts` | `name` | | admin |

Every kind can be read by `viewer`, so a viewer key can validate, plan, export and see drift.
Changes are applied in dependency order, and deletes run in reverse dependency order.
`vigilctl kinds` and **Config as code → Schema** list the kinds of your server, including any that
other modules register, with a complete example of each.

The examples below come from [`examples/vigil-config`](../examples/vigil-config), a working
configuration for a checkout team.

**User**: people who can sign in, be on call and be paged. Passwords never need to be in Git. A
new user gets a temporary password and sets their own. `email` can't change.

```yaml
kind: User
metadata: { name: alice@example.com }
spec: { name: Alice Chen, role: responder, timezone: Europe/London }
```

**Schedule**: rotation layers with participants, referenced by email or by `metadata.name`.

```yaml
kind: Schedule
metadata: { name: checkout-primary }
spec:
  name: Checkout primary on-call
  timezone: Europe/London
  layers:
    - { name: Weekly rotation, rotationType: weekly, shiftLength: 1, startAt: "2026-01-05T09:00:00Z",
        participants: [alice@example.com, bob@example.com] }
```

**NotificationChannel**: Slack, Teams, email, webhooks, PagerDuty, Opsgenie and the other
providers. Credential fields take a `secretRef`. `type` can't change.

```yaml
kind: NotificationChannel
metadata: { name: ops-slack }
spec:
  name: Ops Slack
  type: slack
  config: { webhookUrl: { secretRef: { name: slack, key: webhookUrl } } }
```

**EscalationPolicy**: steps of users, schedules and channels.

```yaml
kind: EscalationPolicy
metadata: { name: payments-escalation }
spec:
  name: Payments escalation
  repeat: 2
  steps:
    - { delayMinutes: 10, targets: [{ schedule: checkout-primary }] }
    - { delayMinutes: 15, targets: [{ user: alice@example.com }, { channel: ops-slack }] }
```

**Service**: owns monitors and alerts and pages through its escalation policy.

```yaml
kind: Service
metadata: { name: checkout-api }
spec: { name: Checkout API, escalationPolicy: payments-escalation }
```

**Monitor**: every monitor type: uptime, API, browser and telemetry (metric, log, APM and the
others), plus composites. `config` is the same per-type config the API takes. `type` can't change.

```yaml
kind: Monitor
metadata: { name: checkout-api-uptime }
spec:
  name: Checkout API uptime
  type: http
  intervalSeconds: 30
  failureThreshold: 2
  severity: critical
  service: checkout-api
  channels: [ops-slack]
  config:
    url: { envRef: CHECKOUT_API_URL }
    expectedStatus: 200-299
    assertions: [{ source: latency, operator: lt, target: 1000 }]
---
kind: Monitor
metadata: { name: checkout-api-degraded }
spec:
  name: Checkout API degraded
  type: composite
  config:
    monitors: [{ ref: a, monitor: checkout-api-latency }, { ref: b, monitor: checkout-api-error-logs }]
    expression: a && b
```

**SLO**: an objective over monitor checks, with optional burn-rate paging.

```yaml
kind: SLO
metadata: { name: checkout-api-availability }
spec: { name: Checkout API availability, monitors: [checkout-api-uptime], target: 99.9, windowDays: 30,
        service: checkout-api, burnAlert: true }
```

**MaintenanceWindow**: a one-time, recurring (`cron`) or manual window that silences monitors.

```yaml
kind: MaintenanceWindow
metadata: { name: checkout-db-patching }
spec: { title: Checkout database patching, strategy: recurring, cron: "0 2 * * 0", durationMinutes: 60,
        timezone: Europe/London, monitors: [checkout-api-uptime] }
```

**StatusPage**: components backed by monitors. `accessPassword` takes a `secretRef`.

```yaml
kind: StatusPage
metadata: { name: checkout-status }
spec:
  title: Acme Checkout status
  published: true
  components:
    - { name: Checkout API, monitors: [checkout-api-uptime] }
```

**Dashboard**: widgets with their layout. SLO widgets take `slo: <name>` and alert lists take
`service: <name>`.

```yaml
kind: Dashboard
metadata: { name: checkout-api-overview }
spec:
  title: Checkout API overview
  defaultRange: 4h
  widgets:
    - { id: availability, type: slo, title: Availability, layout: { x: 0, y: 0, w: 4, h: 4 },
        options: { slo: checkout-api-availability } }
```

**LogPipeline**: ingest-time processing of logs.

```yaml
kind: LogPipeline
metadata: { name: checkout-logs }
spec:
  name: Checkout logs
  filter: "service:checkout"
  processors: [{ type: add_tag, name: Tag the owning team, tags: { team: checkout } }]
```

**CloudAccount**: AWS, GCP and Azure accounts that Opsvorn polls. Credentials go under `secrets`,
which is write-only. `provider` can't change.

```yaml
kind: CloudAccount
metadata: { name: production }
spec:
  provider: aws
  name: production
  externalId: "123456789012"
  config: { regions: [eu-west-1] }
  secrets: { secretAccessKey: { secretRef: { name: aws-prod, key: secretAccessKey } } }
```

## Names, references and adoption

**References.** Wherever a spec points at another resource (a monitor's `service`, a policy's
`schedule`, an SLO's `monitors`), write that resource's `metadata.name`. Any live resource can also
be referenced by its id or by its name in Opsvorn: its display name, title, slug or email, and for
users their name and for status pages their title. Exact matches win, then matches that ignore case,
then the lowercase slug that the Resources tab and export show (`Ops webhook` → `ops-webhook`).
A reference that matches more than one resource is an error that asks for the `metadata.name` or
id. Documents may reference each other in any order: the plan creates them in dependency order.

**How a document finds its live resource**, in this order:

1. its **binding**: the record of an earlier apply of the same `kind` and `metadata.name`;
2. the `vigil.dev/id` annotation (when no resource has that id, the plan warns and goes on to
   step 3);
3. a live resource whose identity field (the `nameField` in the table above) equals the
   document's value for that field, or its `metadata.name` when the spec leaves the field out,
   first exactly and then ignoring case.

When a document matches a resource that isn't managed yet, the plan **adopts** it. Adoption shows as
`adopt` in the plan, with any field differences. This is how an existing Opsvorn moves to code without
recreating anything: export, commit, apply. If several resources match, the plan stops with an error
that lists their ids, so you can pin one with `vigil.dev/id`.

**Renames.** Changing a display name is a normal update. To change `metadata.name`, keep the id
annotation on the document, or rename it in one apply: when the old name disappears and the new
document matches the same resource, the plan shows `renamed from`.

**Ownership.** A resource that one Git source manages can't be changed from another source or from
a manual apply. That's an error, unless you pass `--take-over` (`takeOver: true`), which moves the
resource to the new owner and is shown as a warning in the plan.

## Variables and secrets

### `envRef`: values that differ per environment

```yaml
config:
  url: { envRef: CHECKOUT_API_URL }
```

`envRef` can stand in for any string value. It's resolved when the plan is made, and where the
value comes from depends on who makes the plan:

- **`vigilctl`**: `--var NAME=VALUE` wins over `--var-file FILE`, which wins over a
  `VIGIL_VAR_<NAME>` environment variable, which wins over an environment variable called `NAME`
  (only names that the files reference are read).
- **The API**: the `env` object of the request body.
- **A Git source**: the source's **variables** (Sources → Variables).

A missing value is an error (`environment value "CHECKOUT_API_URL" was not provided`), so nothing is
applied with a blank URL.

### `secretRef`: credentials that never go into Git

```yaml
config:
  webhookUrl: { secretRef: { name: slack, key: webhookUrl } }   # or secretRef: slack/webhookUrl
```

Secrets are stored in Opsvorn, encrypted with the server key, under **Config as code → Secrets** or
with `vigilctl secrets set slack webhookUrl=https://hooks.slack.com/…`. The model:

- **Write-only.** Values are never returned by the API, the CLI, exports or plans. A secret lists
  its keys and the resources that use it (`usedBy`). A secret in use can't be deleted without
  `force`.
- **Admins only.** Only admins can create secrets or apply documents that resolve them. For a
  non-admin, or when the secret doesn't exist, a create that needs the secret is an error. An
  update keeps the current value and adds a warning.
- **Compared as hashes.** Plans compare secret values as keyed hashes. A changed secret shows in
  the plan as `(sensitive value)`, so neither value is revealed. A new value for a stored secret is
  applied by the next apply. For a Git source, that's the next new commit or a forced sync.
- **Exports never contain secrets.** Every credential field is exported as a `secretRef`: the one
  it was applied with, or a generated name. The export lists the secrets you need to create
  (`SECRETS.md` in a directory export).

Fields that are secret per kind: user passwords; channel credentials; monitor basic-auth passwords,
sensitive headers and browser or multistep variables; status page passwords; cloud account
`secrets`. A literal value in one of these fields still works, but it puts the credential in Git.

## Plans and applies

A **plan** compares the documents with what's live and lists every change:

```text
Opsvorn will make these changes:

  ~ Monitor/checkout-api-uptime "Checkout API uptime"  monitors/checkout-api.yaml #1
      ~ failureThreshold: 2 → 3
  + SLO/checkout-api-availability "Checkout API availability"  slos.yaml #1
      + burnAlert: true
      + monitors: ["checkout-api-uptime"]
      + name: "Checkout API availability"
      + service: "checkout-api"
      + target: 99.9
      + windowDays: 30
  - Dashboard/old-overview "Old overview"

Plan: 1 to create, 1 to update, 1 to delete, 13 unchanged.
```

- **Three-way diffs.** Each field is compared with the live value and with what was last applied.
  A difference is shown only when the document changed or the live value changed since the last
  apply. The API's own normalization (defaults, ordering, formatting) never shows up as a change, so
  planning the same files again after an apply shows
  `No changes. 16 resources match the configuration.`
- **Stored plans.** `vigilctl plan` and the UI store the plan, with its commit, branch, message and
  author when they're known. Review it under **Config as code → Plans**, then apply or discard it.
  `vigilctl plan --no-save`, `diff` and the API with `save: false` make a transient plan that isn't
  stored.
- **Applying exactly what was reviewed.** Applying a stored plan plans again and applies only the
  changes that are still identical: same action, same live state, same desired state. Anything that
  changed in the meantime is skipped with "Changed since the plan was made", never overwritten.
  Applying files directly (`vigilctl apply vigil/`) plans and applies in one step.
- **Order and partial failure.** Creates and updates run in dependency order, then deletes in
  reverse order. When a resource fails, everything that depends on it is skipped with "Depends on
  X, which was not applied". The plan's status is `applied`, `partial`, `failed` or `noop`, and every
  resource has its own result.
- **Prune.** Resources that this configuration manages but that are no longer in the files are
  kept, with a warning, unless you prune. A Git source prunes when **Prune** is on. A manual apply
  with `--prune` deletes only kinds the files contain; `--prune-kinds Monitor,SLO` names them
  exactly. An empty checkout never prunes: a sync that finds no files fails instead.
- **Roles.** Planning needs `viewer`. Applying needs each changed kind's write role (see the table),
  and the API key's role counts too. A plan that touches a kind you can't write is `invalid` and
  changes nothing. Plans from a Git source can only be applied or discarded by admins.
- **One at a time.** Applies are serialized, so two applies never interleave. A plan that sat in
  `applying` because the server stopped is marked failed by the hourly housekeeping.
- **Audit.** Every write goes through the same REST endpoint the web app uses, with your identity,
  so it's validated and audited like any other change. The plan records who planned and who applied.

Plan statuses: `planned`, `pending_approval` (a source plan waiting for an admin), `applying`,
`applied`, `partial`, `failed`, `invalid` (errors in the documents or missing roles), `noop`,
`discarded` and `superseded` (a newer commit of the same source replaced it). History is kept for
30 days. The last successful plan of each source is always kept, because drift revert uses it.

## Drift

Every 10 minutes Opsvorn re-reads each managed resource and compares the managed fields with the state
right after the last apply.

| Status | Meaning |
|---|---|
| `in_sync` | Nothing changed outside of code |
| `drifted` | A managed field changed, for example someone edited the threshold in the UI. The report shows the field diff. |
| `missing` | The resource was deleted outside of code |
| `error` | The resource couldn't be read |

See **Config as code → Drift** (**Check now** runs it immediately), `vigilctl drift [--check]`
(exit 2 when anything drifted), or `GET /api/v1/gitops/drift`. Each Git source chooses how to react
when its resources drift:

- **Notify**: sends a message to the selected notification channels when drift is first found and
  whenever it changes, linking to the drift report.
- **Page**: opens an alert on a service, which pages through its escalation policy. The alert
  resolves itself at the next drift check or sync after all of the source's resources are back in
  sync, as long as its last sync succeeded.
- **Revert**: re-applies the source's last successful plan, so Git stays the source of truth. A
  revert never prunes.

The reactions combine. With both revert and page on, the drift still pages, and the alert resolves
at the next check after the revert. Fields a document doesn't list are never reported as drift.
Neither is anything on resources that code doesn't manage.

## Git sources

| Type | What Opsvorn fetches | Commit shown in history |
|---|---|---|
| **GitHub** | `repo` (`owner/name`) at `branch` through the GitHub REST API (`apiUrl` for GitHub Enterprise), as a tarball | The commit SHA, message and author |
| **HTTPS** | `url`: a `.tar.gz` or `.tar` archive (`stripComponents` removes leading folders) or a single YAML or JSON file. Branch archive URLs from GitLab, Gitea and similar hosts work; for a private repository, the host must accept the token as a bearer token. | A hash of the download |
| **Directory** | `dir`, an absolute path on the Opsvorn server, for example a mounted volume or a checkout that another tool keeps up to date. | A hash of the files |

Only admins can create, change, test or delete sources. `path` limits a source to a folder of the
repository. Every type can have **variables** for `envRef`. GitHub and HTTPS sources can have a
**token**, sent as `Authorization: Bearer …` and stored encrypted. Tokens and webhook secrets are
write-only.

| Setting | Effect |
|---|---|
| **Apply automatically** (`autoApply`) | On: every new commit is applied. Off: the plan is stored as `pending_approval`, admins are notified, and an admin applies or discards it under Plans. |
| **Prune** | Delete resources this source manages that were removed from the files |
| **Poll every** (`pollMinutes`) | Fetch on a schedule. `0` means webhook and manual syncs only. |
| **On drift** | Notify channels, page a service, and/or revert (see [Drift](#drift)) |
| **Run as** (`runAsUserId`) | The user whose role applies the source's changes, for polls, webhooks and manual syncs alike. It defaults to the user who created the source. If that user no longer exists, the first owner is used, or else the oldest admin. |
| **Enabled** | A disabled source ignores polls and webhooks. Manual syncs still work. |

A sync fetches the source and skips the commit if it was already applied, is waiting for approval,
or was discarded. **Sync now** with **Force** plans the same commit again. A newer commit supersedes
the source's older unapplied plans. When a sync fails (the fetch, invalid documents or a failed
apply), the source shows the error. It also notifies the source's channels once for each new
failure, and pages its service if one is set; that alert resolves after the next successful sync.
Each source has a **History** of its plans, with the commit, author, summary and result.

### Webhooks

Each source shows its webhook URL: `https://<vigil>/gitops/webhooks/github/<source-id>`. It's at the
root of the server, not under `/api/v1`. Set a **webhook secret** on the source first: without one,
the source refuses every delivery, and deliveries without a valid signature are refused too.

- **GitHub**: Repository settings → Webhooks → Add webhook. Use the URL above, content type
  `application/json`, the same secret, and "Just the push event". Opsvorn checks the
  `X-Hub-Signature-256` HMAC of the body, answers `ping` events, and ignores pushes to other
  branches.
- **GitLab**: Settings → Webhooks, with the URL above, the secret as the **Secret token**, and
  "Push events". Opsvorn checks `X-Gitlab-Token`. Use an HTTPS source with the archive URL of the
  branch.
- **Anything else**: send a `POST` with `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>`.

The webhook answers at once (`202`) and syncs in the background. Add `?wait=true` to wait for the
result.

## The CLI

`vigilctl` is one file (`tools/vigilctl/vigilctl.mjs`) that runs on Node.js 18 or later with no
`npm install`. Every server hosts the copy it was built with at `/api/v1/gitops/cli/vigilctl.mjs`,
along with its offline schema at `/api/v1/gitops/cli/schema.json`. The web app has install
instructions under **Config as code → CLI**.

| Command | What it does |
|---|---|
| `validate [PATH…]` | Check files offline against the bundled schema; `--online` also checks references and secrets |
| `diff`, `plan`, `apply [PATH…]` | Show, store or apply a plan (`apply --plan ID` applies a reviewed plan); `diff` and `plan --detailed-exitcode` exit 2 when there are changes |
| `export [KIND…]` | Write live resources as YAML: one file per kind (`-d DIR`), one file (`--out`) or a tarball (`--tar`) |
| `get`, `delete`, `kinds`, `schema` | Inspect resources and kinds; delete one resource |
| `drift`, `sources`, `sync NAME`, `plans …` | Drift reports, Git sources, and stored plans |
| `secrets [list\|set\|delete]` | Manage stored secrets (admins) |
| `import uptime-kuma`, `import datadog-monitors` | Convert other tools' configuration (see [Importers](#importers)) |
| `iac-scan [PATH…]` | Send Terraform, Kubernetes and Dockerfiles to the posture scanner |
| `login`, `logout`, `whoami`, `profiles` | Accounts and several servers side by side |

Exit codes: `0` for success; `1` for an error, an invalid configuration or a failed apply; and `2`
when `diff`, `plan --detailed-exitcode` or `drift` finds changes or drift. `vigilctl help COMMAND`
shows every option. The README has the full reference, including CI usage and profiles.

## The GitHub Action

[`examples/github-action`](../examples/github-action) is a composite action around `vigilctl`:

- **Pull requests** are validated offline, which needs no secrets, so forks work. Then they're
  planned against Opsvorn. The plan is posted as one pull request comment that's updated on every
  push, and written to the job summary.
- **Pushes to the default branch** are applied. The run shows up in Opsvorn under Plans with its
  commit, branch and author.

Give it a `VIGIL_TOKEN` secret and a `VIGIL_URL` variable. A `viewer` key is enough for plans; see
[Roles](#plans-and-applies) for applies. The Action and a Git source are alternatives: use the
Action when CI should be the place that applies, and a Git source when Opsvorn should pull.

## Importers

Both importers produce ordinary documents for you to review, commit and apply. Nothing is applied
by the import itself. Anything that needs a human gets a `vigil.dev/todo` annotation that says
why, and anything that can't be expressed is listed as skipped. Credentials found in the input
become `secretRef`s. With **store secrets** (admins), their values are saved as Opsvorn secrets
during the import.

**Uptime Kuma**: the JSON backup from Settings → Backup → Export.

| Uptime Kuma | Opsvorn |
|---|---|
| HTTP, keyword and JSON query monitors | `http` monitors with keyword and JSON-path assertions |
| Certificate expiry notification on an HTTPS monitor | An extra TLS certificate monitor |
| Port, ping (also Tailscale) and DNS | `tcp`, `ping`, `dns` |
| Push | `heartbeat` |
| Real browser | `browser` |
| Postgres, MySQL, MongoDB, Redis, SQL Server, MQTT and gRPC | `tcp` checks of the host and port, marked TODO |
| Groups and tags | Tags (`group:<name>` for groups) |
| Notifications (Slack, Discord, Teams, Mattermost, Google Chat, webhook, Telegram, SMTP, PagerDuty, Opsgenie, ntfy, Gotify, Pushover and Twilio) | `NotificationChannel`s |
| Maintenance (manual, single, cron, weekday and day-of-month) | `MaintenanceWindow`s, in their own time zone |

**Datadog monitors**: the JSON of `GET /api/v1/monitor`, one monitor, or `{ "monitors": [...] }`.
`vigilctl import datadog-monitors --api` reads them from Datadog with `DD_API_KEY` and
`DD_APP_KEY`. The keys go only to Datadog, never to Opsvorn.

| Datadog | Opsvorn |
|---|---|
| `metric alert`, `query alert` (including anomaly, forecast, outlier and change detection) | `metric` monitors, with the query translated to Opsvorn's metric query language where possible |
| `log alert` | `log` monitors |
| `trace-analytics alert` | `apm` monitors |
| `error-tracking alert` | `error_tracking` monitors |
| `composite` | `composite` monitors that reference the converted monitors |
| `@slack-…`, `@pagerduty-…` and other handles | Channel references through `--channel-map handle=channel`, otherwise a TODO |
| Synthetics, service check, process, event, RUM, SLO, audit and CI monitors | Skipped, with a hint about the Opsvorn equivalent. Synthetics monitors don't contain the test itself. |

In the UI, **Config as code → Import** uploads a file, shows the documents with the TODOs, and plans
and applies them in one place.

## Export

`vigilctl export`, **Config as code → Export** and `GET /api/v1/gitops/export` write live resources
as documents. An export can be limited to some kinds, to resources that are already managed, or to
one source. Resources they reference are included by default.

- Managed resources keep their `metadata.name`. Others get a lowercase slug of their display name,
  and one whose name is shared with another resource also gets an id annotation.
- Secret values are never exported (see [Secrets](#secretref-credentials-that-never-go-into-git)).
- Exporting and planning the result shows no changes. The tests check this round trip for every
  built-in kind.
- Formats are multi-document YAML, JSON, a tarball with one file per kind, or a JSON listing of
  those files (`format=files`).

## API

Every endpoint is under `/api/v1/gitops` unless noted. `GET /api/v1/openapi.json` (viewer) is the
OpenAPI 3.1 document of the whole Opsvorn API, built from the routes that are actually registered. It
includes the config-as-code document schemas, so it's always current. The web app renders it under
**Config as code → API**. Writes also need the write role of each kind they change.

| Endpoint | Role | Purpose |
|---|---|---|
| `GET /schema`, `GET /schema?kind=`, `GET /schema/:file` | public | JSON Schemas (`all.json` or `<Kind>.json`) |
| `GET /cli`, `/cli/vigilctl.mjs`, `/cli/schema.json` | public | CLI download |
| `GET /kinds` | viewer | Kinds with roles, examples and counts |
| `POST /validate` | viewer | Validate `{yaml}`, `{files}` or `{documents}` |
| `POST /plan` | viewer | Plan (`save`, `prune`, `pruneKinds`, `takeOver`, `env`, `commit`, `ref`, `commitMessage`, `commitAuthor`) |
| `POST /apply` | responder | Apply documents, or `{planId}` |
| `GET /plans`, `GET /plans/:id` | viewer | Plan history and details |
| `POST /plans/:id/apply`, `/plans/:id/discard` | responder (admin for a source plan) | Approve or discard |
| `GET /export` | viewer | Export (`kinds`, `format`, `managedOnly`, `sourceId`, `dependencies`, `ids`, `download`) |
| `GET /resources` | viewer | Live resources with their config-as-code state |
| `DELETE /resources/:kind/:name` | responder (admin with `force`) | Delete a resource (`force` for one a source manages) |
| `POST /resources/:kind/:name/release` | responder (admin when a source manages it) | Stop managing a resource without deleting it |
| `GET /managed?kind=&id=` | viewer | Where a resource comes from, plus its drift |
| `GET /overview` | viewer | Counts per kind, drift, sources and recent plans |
| `GET /drift`, `POST /drift/check` | viewer / responder | The drift report; check now |
| `GET /sources`, `GET /sources/:id`, `GET /sources/:id/history` | viewer | Git sources |
| `POST /sources`, `PATCH`/`DELETE /sources/:id`, `POST /sources/test`, `/sources/:id/test` | admin | Manage and test sources |
| `POST /sources/:id/sync` | responder | Sync now (`force`, `wait`) |
| `GET`/`POST /secrets`, `PATCH`/`PUT`/`DELETE /secrets/:name` | admin | Stored secrets (values are write-only) |
| `POST /import/uptime-kuma`, `/import/datadog` | viewer (admin to store secrets) | Importers |
| `POST /gitops/webhooks/github/:sourceId` at the server root, not under `/api/v1` | signature | Push webhooks (GitHub HMAC or GitLab token) |

## Extending: adding a resource kind

A kind is an adapter between documents and the REST API of an area. Register it with
`registerResourceKind`, and it's planned, applied, exported, drift-checked, schema-documented and
available to the CLI with nothing else to wire up. Here is a compact example for a hypothetical
`Runbook` kind, modelled on the SLO adapter in `gitops/kinds/monitoring.ts`:

```ts
import { z } from 'zod';
import { registerResourceKind, type KindContext } from '../registry';
import type { PathSeg } from '../util';
import { refId, refName, zDisplay, zRef } from './common';

const runbookSpec = z.strictObject({
  title: zDisplay,
  body: z.string().max(100_000).optional(),
  service: zRef.nullable().optional().describe('Service that owns the runbook'),
});
type RunbookSpec = z.infer<typeof runbookSpec>;

const body = (k: KindContext, s: RunbookSpec) => ({
  title: s.title,
  body: s.body,
  ...(s.service !== undefined ? { serviceId: refId(k, 'Service', s.service) } : {}),
});

registerResourceKind<RunbookSpec, any>({
  kind: 'Runbook',
  plural: 'runbooks',
  category: 'Reliability',
  description: 'Step-by-step guides linked from alerts.',
  nameField: 'title',               // the live field that identifies a resource for adoption
  schema: runbookSpec,              // strict zod object: drives validation, JSON Schema and OpenAPI
  example: { title: 'Checkout is down', body: '1. Check the deploys…', service: 'checkout-api' },
  dependsOn: ['Service'],           // apply order
  readRole: 'viewer',
  writeRole: 'responder',
  references: (s) => (s.service ? [{ kind: 'Service', path: ['service'] as PathSeg[] }] : []),
  list: (k) => k.io.get('/runbooks'),
  idOf: (r) => r.id,
  nameOf: (r) => r.title,
  toSpec: (r, k) => ({ title: r.title, body: r.body, service: refName(k, 'Service', r.serviceId) }),
  create: async (k, spec) => (await k.io.post('/runbooks', body(k, spec))).id,
  update: async (k, id, spec) => { await k.io.put(`/runbooks/${id}`, body(k, spec)); },
  remove: async (k, id) => { await k.io.del(`/runbooks/${id}`); },
});
```

The rules that keep plans honest:

- **`toSpec` must be the inverse of the write.** It should produce the spec that, when applied,
  gives the same live resource, with ids turned back into names (`refName`, `names`). The round-trip
  test (export → plan shows no changes) is the check: add your kind to
  `apps/server/test/gitops-roundtrip.test.ts`.
- **Write through `k.io`**, not the database. `k.io` calls Opsvorn's REST API in-process as the user
  who applies, so roles, validation, side effects and the audit log stay in one place.
- **Declare `references`** for every field that names another resource. The engine resolves them,
  orders the apply, and reports dangling references. In `toSpec`/`create`, use `refId`/`ids` to
  turn names into ids, and `refName`/`names` for the reverse.
- **Declare `secretPaths`** for credential fields. They're compared as hashes, exported as
  `secretRef`, and never shown. If the API masks a value on read, return the mask (`MASK`) from
  `toSpec`.
- **`immutable`** lists fields that can't change after create. The plan explains that a new
  `metadata.name` is needed instead.
- **`normalize`** (optional) cleans a spec before comparing it, for example by sorting a list the API
  reorders.

Import the module from `gitops/kinds/index.ts` so that it registers at startup, then regenerate
the CLI's bundled schema:

```sh
cd apps/server && UPDATE_SCHEMA=1 VIGIL_TEST_WORKERS=2 pnpm exec vitest run test/gitops-core.test.ts
```

### Marking managed resources in the UI

`apps/web/src/components/ManagedByCode.tsx` exports:

- `useManagedByCode(kind, id)`, which returns the `GET /gitops/managed` record (or `null`), cached
  with TanStack Query;
- `<ManagedByCode kind="Monitor" id={monitor.id} />`, a banner that renders nothing for unmanaged
  resources. For managed ones it shows the source, the file (linked to the commit on GitHub), when it
  was applied, and the drift status, with a link to the drift report.

Mount the banner at the top of a resource's detail or edit page. A UI edit to a managed resource
isn't blocked: it shows up as drift, and the source decides whether to revert it. To refuse such
edits on the server instead, call
`assertNotManaged(ctx, req, 'Monitor', id)` from `gitops/managed.ts` at the start of the update
handler. It throws `409` for resources a Git source manages, unless the request comes from config
as code itself or sends `x-vigil-override-gitops: true`.

### Documenting routes in OpenAPI

Every route of the server appears in `/api/v1/openapi.json` automatically, with its path parameters
and the role its guard requires. To describe the body, query and response too, call
`describeRoute('POST', '/api/v1/<area>/things', { summary, body: zodSchema, response })` from
`gitops/openapi.ts` next to the route. The zod schemas are converted to JSON Schema.

## Limits and known gaps

- A request or file set can be up to 16 MB, with at most 5,000 files per source.
- Not managed by code yet: schedule overrides, the order of log pipelines, API keys, ingest keys
  and integrations other than notification channels.
- A secret's value is compared only as a hash, so drift can't say what changed inside a secret.
- Unknown keys inside a monitor's `config` are ignored rather than reported.
- An export writes the current values of fields that were applied from an `envRef`. Put the `envRef`
  back before committing an export that should work in several environments.
- The importers translate what has a clear equivalent and mark everything else TODO. Review the
  output before applying it.
