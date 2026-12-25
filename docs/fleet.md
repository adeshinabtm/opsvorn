# Fleet automation

Fleet automation keeps an inventory of everything that sends data to Opsvorn: OpenTelemetry
Collectors, agents, Opsvorn runners, instrumented services and host shippers. It tracks each one's
health, version and running configuration. Collectors connect over OpAMP (the Open Agent Management
Protocol) and SDKs poll for remote settings. You manage their configuration from Opsvorn with
versioned YAML templates, ship changes in staged rollouts that pause and roll back on their own, and
page someone when an agent turns unhealthy, goes quiet, falls behind its target version or drifts
from its configuration.

| Where | What |
| --- | --- |
| `apps/server/src/shared/fleet.ts` | Types, labels, selectors and version matching, the rollout strategy and batch planning, rule thresholds |
| `apps/server/src/fleet/opamp-proto.ts` | The OpAMP protobuf messages, hand-encoded (no generated code, unknown fields skipped) |
| `apps/server/src/fleet/opamp.ts` | The OpAMP server: registration, status, health, effective config, offers and commands |
| `apps/server/src/fleet/sdk-config.ts` | SDK remote configuration with ETags |
| `apps/server/src/fleet/discovery.ts` | Senders found from their telemetry, runner locations and host reports; the ingest tap |
| `apps/server/src/fleet/template.ts` | Template rendering, per-kind YAML validation and hashing |
| `apps/server/src/fleet/configs.ts` | Configurations and versions, assignment, auto-assignment, previews and diffs |
| `apps/server/src/fleet/rollouts.ts` | Staged rollouts: planning, batches, health waits, auto-pause, rollback |
| `apps/server/src/fleet/store.ts` | The inventory: rows, computed health and configuration state, the event log |
| `apps/server/src/fleet/health.ts` | Health refresh and alert rules (page or notify) |
| `apps/server/src/fleet/upgrades.ts` | Upgrade targets and upgrade commands |
| `apps/server/src/fleet/overview.ts`, `runtime.ts` | The overview and the background loops |
| `apps/server/src/api/fleet.ts` | The UI API, `POST /v1/opamp` and `GET /v1/fleet/sdk-config` |
| `apps/web/src/pages/fleet/` | The UI: overview, inventory, configurations, rollouts, rules, upgrades and setup |
| `apps/server/scripts/demo-fleet.ts`, `dev-fleet.ts` | Demo data with live fake collectors, and the dev server |
| `apps/server/test/fleet-*.test.ts` | Unit tests (protobuf fixtures, templates, selectors) and API tests |

```mermaid
flowchart LR
  C[Collectors and agents] -- OpAMP over HTTP --> O[/v1/opamp/]
  S[SDKs] -- poll with ETag --> SC[/v1/fleet/sdk-config/]
  T[Spans, logs, host reports, runner locations] -- discovery --> I
  O --> I[(Inventory)]
  SC --> I
  CF[(Configurations and versions)] -- assign --> I
  R[Rollouts] -- batches --> I
  I -- health and data --> R
  R -- too many failures --> P[Pause and roll back]
  I --> H[Health and config state]
  H --> RU[Alert rules]
  RU -- page --> AL[Alerts on a service]
  RU -- notify --> N[Channels]
  O -- remote config, restart --> C
  SC -- sampling, log level, toggles --> S
```

## The inventory

Every sender is one row on `/fleet/inventory`, with its kind, how Opsvorn learned about it, its health
and its configuration state.

| Kind | What it is | How it gets in |
| --- | --- | --- |
| Collector | An OpenTelemetry Collector | OpAMP |
| Agent | Any other OpAMP agent | OpAMP |
| Runner | An Opsvorn runner at a private location | Its location's check-ins, or OpAMP |
| SDK | An instrumented service, per service and environment | Polling `/v1/fleet/sdk-config`, or its spans and logs |
| Shipper | A host agent such as the Opsvorn Agent or the Datadog Agent | Host reports to the intake |

**Health** comes from heartbeats and data:

- OpAMP agents and runners heartbeat. They're *disconnected* after an OpAMP `agent_disconnect`,
  *silent* after 3 minutes without a message, *unhealthy* when they report so, and *degraded* when a
  component is unhealthy or the last remote configuration failed.
- SDKs and shippers are *silent* after 15 minutes without data or a poll.

**Configuration state** compares what Opsvorn wants an agent to run with what it reports:

| State | Meaning |
| --- | --- |
| Unmanaged | Configurable, but no configuration is assigned |
| Not configurable | It can't take remote configuration: an OpAMP agent without `AcceptsRemoteConfig`, an SDK that only sends telemetry, a discovered runner or shipper |
| Pending | Offered and not acknowledged yet |
| Applying, Applied, Failed | As the agent reports it |
| Drifted | It runs something else. See [Drift and Re-send](#drift-and-re-send) |

Senders not heard from for 30 days are removed every hour, unless a rollout still targets them.
**Remove** in the agent drawer removes one now; it comes back if it reports again.

## Connecting senders

The setup page (`/fleet/setup`) shows these snippets with your Opsvorn URL filled in. Both endpoints
take an [ingest key](telemetry/ingest.md) as `Authorization: Bearer <key>` or any other header the
intake accepts.

### OpenTelemetry Collectors over OpAMP

Run the collector under the [OpAMP supervisor](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/cmd/opampsupervisor)
for full remote management. The supervisor reports health, version and the running configuration,
applies the configurations you ship from Opsvorn, and restarts the collector on request.

```yaml
# supervisor.yaml
server:
  endpoint: https://opsvorn.example.com/v1/opamp
  headers:
    Authorization: "Bearer ${env:OPSVORN_INGEST_KEY}"
capabilities:
  accepts_remote_config: true
  reports_effective_config: true
  reports_remote_config: true
  reports_health: true
  accepts_restart_command: true
agent:
  executable: /otelcol-contrib
  description:
    non_identifying_attributes:
      deployment.environment.name: production
storage:
  directory: /var/lib/otelcol/supervisor
```

```sh
OPSVORN_INGEST_KEY=vgi_… opampsupervisor --config supervisor.yaml
```

A collector that keeps its own configuration can use the `opamp` extension instead. It shows up with
health, version and its running configuration, and Opsvorn marks it *Not configurable*.

```yaml
extensions:
  opamp:
    server:
      http:
        endpoint: https://opsvorn.example.com/v1/opamp
        headers:
          Authorization: "Bearer ${env:OPSVORN_INGEST_KEY}"
        polling_interval: 30s
    capabilities:
      reports_effective_config: true
      reports_health: true

service:
  extensions: [opamp]
```

Opsvorn names and classifies an OpAMP agent from its description attributes:

- **Kind:** `opsvorn.fleet.kind` if set. Otherwise an `opsvorn.location.id` attribute or the
  `opsvorn-runner` service makes it a runner, a `service.name` containing `collector` or `otelcol` a
  collector, and a `telemetry.sdk.language` attribute an SDK. Anything else is an agent.
- **Name:** `opsvorn.fleet.name`, else (for SDKs) the service name, else the first of `k8s.pod.name`,
  the host, `service.instance.id` and the service name. With none of them it's "Collector 1a2b3c4d"
  and so on, from the UID.
- **Environment, version, host, OS and architecture** come from the usual semantic conventions:
  `deployment.environment.name` (or `deployment.environment`), `service.version`, `host.name` (or
  `k8s.node.name`), `os.type` (or `os.description`) and `host.arch`.

Protocol notes:

- Only the HTTP transport is served: `POST /v1/opamp` with an `application/x-protobuf` body, plain
  or with `content-encoding: gzip`. Agents poll; each answer carries the remote configuration and
  any pending command.
- An agent without an instance UID (or that asks for a new one) is assigned a 16-byte UID.
  UIDs over 64 bytes are refused.
- When Opsvorn misses a message (a sequence number gap) or doesn't know the agent yet, it sets
  `ReportFullState` and the agent sends everything again.
- A malformed message gets `400` with an OpAMP `ServerErrorResponse`. A failure on Opsvorn's side
  gets `503` with `retry-after: 30`. A missing or invalid key gets `401`, and any other content
  type `415`.
- Effective configurations over 512 KiB and component health past 200 entries are cut.
- Opsvorn advertises `AcceptsStatus`, `OffersRemoteConfig`, `AcceptsEffectiveConfig` and
  `AcceptsPackagesStatus`. Package statuses (up to 100) are recorded on the agent and returned by
  the API, but Opsvorn doesn't offer packages.

### SDK remote configuration

An instrumented service polls for its sampling rate, log level and feature toggles every 30 to 60
seconds:

```sh
curl -s -D - -G "https://opsvorn.example.com/v1/fleet/sdk-config" \
  -H "Authorization: Bearer $OPSVORN_INGEST_KEY" \
  -H 'If-None-Match: "<etag from the last answer>"' \
  -d service=checkout -d env=production \
  -d sdk=opentelemetry -d sdk_version=1.5.0 \
  -d language=nodejs -d version=2.14.0
```

```http
HTTP/1.1 200 OK
etag: "4f1c2a9e0b7d"
cache-control: private, max-age=60

{
  "service": "checkout",
  "env": "production",
  "samplingRate": 0.25,
  "logLevel": "info",
  "toggles": { "profiling": false },
  "config": { "id": "…", "name": "Checkout SDK settings", "version": 3 },
  "etag": "4f1c2a9e0b7d"
}
```

- `service` is required. `env`, `version` (the service's), `sdk`, `sdk_version`, `language` and
  `host` select the matching SDK configuration and keep the inventory accurate.
- Send the ETag back in `If-None-Match`; Opsvorn answers `304` until something changes. The ETag is
  the SHA-256 of the settings rendered for this service (shortened above), or `default` without a
  configuration.
- Without a configuration the answer has the defaults: sampling rate `1`, log level `info`, no
  toggles, `config: null`.
- The first poll registers the service as a configurable SDK entry (`sdk:<service>|<env>`).
  Delivering settings counts as applying them, so the entry turns *Applied* on the next poll.

The Opsvorn Node SDK (`@opsvorn/sdk-node`) polls this endpoint by itself, every 60 seconds or the
`max-age`. It applies `sampling_rate` (below the server's sampling rules) and `log_level` to what
it sends, honors the `capture_sql` and `profiling` toggles, and exposes every toggle to the app
with `opsvorn.toggle(name)`. Turn it off with `OPSVORN_REMOTE_CONFIG=false`. See
[Remote configuration](../packages/sdk-node/README.md#remote-configuration).

### Found without setup

Discovery runs every minute on the leader, or now with **Discover** on the inventory:

- **Opsvorn runners:** every private location that checks in, with its version and the checks it runs.
- **Instrumented services:** services sending spans or logs, per service and environment, with the
  SDK name and version from their resource attributes (counted by a tap on the ingest stream and
  from the APM service catalog). A service that also polls for settings keeps what it reports
  itself.
- **Host agents:** the Opsvorn Agent and Datadog Agents reporting hosts, with product and version.

Discovered runners, services and shippers are inventory only: they can't take remote configuration.

## Configurations

A configuration is a YAML template for one kind of sender. Its kind decides which agents can run it
and how it's validated:

| Kind | Applies to | Validation |
| --- | --- | --- |
| `collector` | Collectors and agents | `service.pipelines` defines at least one pipeline, and every receiver, processor, exporter, connector and extension the service uses is defined. Unknown top-level sections and unused components are warnings |
| `runner` | Runners connected over OpAMP | `concurrency` 1 to 256, `poll_interval_seconds` 1 to 3600, `log_level`, `browser` (boolean or options), `labels` (mapping) |
| `sdk` | SDKs | `sampling_rate` 0 to 1, `log_level` (`debug`, `info`, `warn`, `error`), `toggles` (booleans) |

```yaml
# An SDK configuration
sampling_rate: 0.25
log_level: info
toggles:
  capture_sql: true
  capture_headers: false
```

### Templates

- `{{ name }}` is replaced with the configuration's variable `name`.
- `{{ agent.field }}` is replaced with the agent's `id`, `name`, `host`, `env`, `version`, `os`,
  `arch`, `service` or `kind`. Control characters are stripped from agent values, so an agent can't
  inject YAML structure.
- An undefined variable, an unknown agent field or an unclosed `{{` is an error; a variable that
  isn't used is a warning.

```yaml
exporters:
  otlphttp:
    endpoint: "{{ opsvorn_url }}"
    headers:
      x-opsvorn-key: "{{ ingest_key }}"
processors:
  resource:
    attributes:
      - { key: collector.name, value: "{{ agent.name }}", action: upsert }
```

**Preview** renders the template for any matching agent, and the editor validates as you type.

### Versions, selectors and assignment

- Every save that changes the template or its variables creates a new version with an optional
  message. Versions are immutable; compare any two with **Diff**.
- Saving never changes what agents run. A rollout does. When a rollout completes, its version
  becomes the configuration's **deployed** version.
- The **selector** limits which agents a configuration is for: kinds, environments, tags (each
  `key=value` must match a tag or an attribute), host, name and service globs, and a version
  constraint such as `<1.5.0`, `>=0.110` or `1.4.*`.
- A configurable agent without a configuration gets the deployed version of the highest-priority
  configuration whose selector matches it, as soon as it connects. After a rollout completes, agents
  in its scope that weren't part of it move to the new version too.
- **Assign** in the agent drawer puts one agent on a chosen configuration and version right away,
  bypassing rollouts. **Stop managing** sends an empty configuration, so an OpAMP agent drops Opsvorn's.
- Deleting a configuration is refused while one of its rollouts is running or paused. Its agents
  keep what they run and become unmanaged.

## Rollouts

A rollout moves the agents a configuration matches (optionally narrowed by its own selector) to one
version in batches. **Plan** shows the batches and the agents left out before anything changes.

| Strategy field | Default | Meaning |
| --- | --- | --- |
| `canary`, `canaryUnit` | 1 agent | The first batch: a number of agents or a percentage. 0 skips the canary |
| `batches` | 3 | Batches in total, including the canary. The rest are spread evenly |
| `waitSeconds` | 60 | The health wait after an agent applies |
| `applyTimeoutSeconds` | 300 | How long an agent gets to apply |
| `maxFailures` | 0 | Failures allowed before the rollout pauses |
| `autoRollback` | on | Put failed agents back on their previous configuration |
| `requireData` | on | An agent that was sending data before the change must send some after it |

The plan leaves out agents that can't take remote configuration, are part of another running
rollout, are silent or disconnected, or already run the version. Silent and disconnected agents get
the version when the rollout completes. A configuration has one active rollout at a time, and a
version with errors can't be rolled out.

Every 5 seconds the leader moves each agent in the current batch along:

1. **Applying:** the agent is offered the configuration (OpAMP agents on their next poll, SDKs on
   theirs).
2. **Verifying:** it reported the new configuration as applied; the health wait starts.
3. **Succeeded:** it stayed healthy, and sent data if `requireData` is on, through the wait.

An agent **fails** when it rejects the configuration, doesn't apply it within the timeout, turns
unhealthy, silent or disconnected, degrades after starting healthy, or sends no data after the
change (it gets the wait plus 3 minutes). With `autoRollback` a failed agent is put back on its
previous configuration (or unmanaged, if it had none) and shows *Rolled back*; without it, it stays
on the new version and shows *Failed*. An agent is *Skipped* when it's removed, is silent or
disconnected when its batch starts, or has its configuration changed outside the rollout.

When failures exceed `maxFailures` the rollout **pauses** and says why. Then:

- **Resume** accepts the failures so far and carries on.
- **Roll back** puts every agent the rollout touched back on its previous configuration.
- **Pause** stops a running rollout by hand.

The rollout page shows each batch, every agent's progress and the rollout's events. Rollouts, pauses,
resumes and rollbacks are audited.

## Drift and Re-send

An agent is **drifted** when either:

- it applied Opsvorn's configuration but its running (effective) configuration changed afterwards,
  for example someone edited the file on the host, or
- it still hasn't reported Opsvorn's configuration 10 minutes after it was assigned.

The drawer's Configuration tab shows the effective configuration next to what Opsvorn wants.
**Re-send** offers the configuration again on the agent's next poll, skipping the usual 5-minute
retry throttle. Drift clears when the effective configuration matches what the agent ran when it
first applied Opsvorn's.

> A supervisor may skip a configuration whose hash it already has. If it does, Re-send has no effect
> and the agent stays drifted. Restart it, or roll out a new version.

## Restart

**Restart** in the drawer queues an OpAMP restart command for agents that advertise
`AcceptsRestartCommand`. It's delivered on the agent's next poll; the drawer shows *Restart pending*
until then. Restarts are audited as `fleet.agent.restart`.

## Alert rules

Rules on `/fleet/rules` check the inventory every 30 seconds. Each has a selector, a threshold and
an action.

| Type | Fires when an agent… | Default threshold |
| --- | --- | --- |
| Unhealthy | is unhealthy, or degraded by an unhealthy component, for at least | 5 minutes |
| Silent | sends no heartbeat or data for (0: as soon as it's silent or disconnected) | 10 minutes |
| Version drift | is behind its upgrade target by at least (0: any version behind) | 2 minor versions |
| Config drift | is drifted for at least | 15 minutes |
| Config rejected | has a failed configuration for at least | 0 minutes |

- **Page** creates an alert on the chosen service, which escalates like any other. The summary
  starts with `[Fleet]` and the dedup key is `fleet:<rule>:<agent>`, so one agent opens one alert.
- **Notify** posts to notification channels only. A page can post to channels as well.
- Both clear on their own when the agent recovers or is removed: the alert resolves and channels get
  a resolved notice.

## Upgrade targets

`/fleet/upgrades` sets the version each kind of sender should run: `collector`, `agent`, `runner`,
`sdk:<name>/<language>` (for example `sdk:opentelemetry/java`) and `shipper:<product>`. For each it
shows the versions running, how far behind they are ("2 minor versions behind") and the commands to
upgrade: Docker and Helm for collectors, the OpAMP supervisor for other agents, npm, pnpm, pip, Go,
NuGet, RubyGems, Composer and Cargo for SDKs (and the agent jar for Java), and a source checkout or
Docker build for Opsvorn runners. A version-drift rule flags agents that fall behind.

## HTTP API

Ingest endpoints take an ingest key. UI endpoints are under `/api/v1` and take a session or an API
key (`vgl_…`, under Profile → API keys): reading needs the viewer role and changing needs the
responder role.

| Endpoint | What it does |
| --- | --- |
| `POST /v1/opamp` | OpAMP over HTTP (protobuf) |
| `GET /v1/fleet/sdk-config` | SDK remote settings, with ETag and `304` |
| `GET /fleet/overview` | Counts, versions against targets, telemetry volume, rollouts, violations, recent events |
| `GET /fleet/agents`, `GET /fleet/agents/:id` | The inventory (filters: `kind`, `health`, `configState`, `env`, `q`, `config`) and one agent with its effective and desired configuration and events |
| `PATCH /fleet/agents/:id`, `DELETE /fleet/agents/:id` | Set tags; remove from the inventory |
| `PUT /fleet/agents/:id/config` | `{ "configId": "…", "version": 3 }` assigns; `{ "configId": null }` stops managing |
| `POST /fleet/agents/:id/restart`, `POST /fleet/agents/:id/resend` | Queue a restart, re-send the configuration |
| `GET /fleet/events` | The fleet event log |
| `POST /fleet/discover` | Run discovery now |
| `GET`, `POST /fleet/configs`; `GET`, `PATCH`, `DELETE /fleet/configs/:id` | Configurations. `PATCH` with a changed template creates a version |
| `POST /fleet/configs/validate` | Validate a template without saving |
| `GET /fleet/configs/:id/versions/:version`, `GET /fleet/configs/:id/diff?from=&to=` | One version, a diff between two |
| `POST /fleet/configs/:id/preview` | Render for an agent (saved or edited template) |
| `GET`, `POST /fleet/rollouts`; `POST /fleet/rollouts/plan`; `GET /fleet/rollouts/:id` | Rollouts, a dry-run plan, one rollout with batches, targets and events |
| `POST /fleet/rollouts/:id/pause`, `/resume`, `/rollback` | Control a rollout |
| `GET`, `POST /fleet/rules`; `PATCH`, `DELETE /fleet/rules/:id` | Alert rules with their current violations |
| `GET /fleet/targets`; `PUT`, `DELETE /fleet/targets/:key` | Upgrade targets |

```sh
export OPSVORN=https://opsvorn.example.com OPSVORN_TOKEN=vgl_...

# Roll a configuration out to staging first: one canary agent, then two batches
curl -X POST $OPSVORN/api/v1/fleet/rollouts \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H 'content-type: application/json' \
  -d '{"configId":"<config id>","selector":{"envs":["staging"]},"strategy":{"canary":1,"batches":3,"waitSeconds":120}}'
```

## Dev data

```sh
cd apps/server
PORT=4045 pnpm exec tsx scripts/dev-fleet.ts
```

The dev server runs Opsvorn in memory with the fleet demo and signs you in as `dev@example.com` /
`opsvorn-dev-pass`. Browsers refuse port 4045 as unsafe: start Chrome with
`--explicitly-allowed-ports=4045`, or pick another `PORT`. A local webhook sink stands in for the
ops channel and prints every notice and page.

The demo (`demo-fleet.ts`) replays a week of history through the real fleet code:

- Three collectors on the shop's Kubernetes cluster, two DaemonSet agents and a gateway, speaking
  OpAMP through in-process fake clients that keep polling every 15 seconds, so Restart and Re-send
  work from the UI.
- Checkout, payments and search polling for SDK settings; checkout is still on SDK 1.4.0 while the
  target is 1.5.0.
- A private runner location, `fra-dc1` in Frankfurt, and the built-in runner.
- The first collector pipeline rollout, the storefront SDK settings, upgrade targets, and a hand
  edit on the gateway that shows up as drift.
- "Enable tail sampling", paused at batch 2 of 3: `otel-agent-r8m4t`, still on collector 0.98.0,
  rejected the new exporter and was rolled back.
- Ingest keys "Fleet collectors" and "Storefront SDKs", and four rules: silent collectors page
  Infrastructure; rejected configurations, outdated senders and configuration drift notify the ops
  channel.

## Background jobs

| Loop | Every | Where |
| --- | --- | --- |
| `fleet.rollouts` | 5 s | Leader |
| `fleet.health` (health refresh, then rules) | 30 s | Leader |
| `fleet.discovery` | 60 s | Leader |
| `fleet.retention` (events and senders older than 30 days) | 1 h | Leader |
| `fleet.tap` (counts spans and logs per sender, flushed every 30 s) | continuous | Every instance |

## Data model

| Table | Holds |
| --- | --- |
| `fleet_agents` | One row per sender: identity, attributes, capabilities, health report, effective configuration, desired and reported hashes, pending commands |
| `fleet_configs`, `fleet_config_versions` | Configurations and their immutable versions with validation results |
| `fleet_rollouts`, `fleet_rollout_targets` | Rollouts and each agent's batch, progress, previous configuration, health at the start and failure reason |
| `fleet_events` | The event log (30 days) |
| `fleet_targets` | Upgrade targets |
| `fleet_alert_rules`, `fleet_alert_states` | Rules and, per rule and agent, when a violation started, when it fired and the alert it opened |
| `fleet_signal_buckets` | Spans and logs per sender in 5-minute buckets (2 hours) |

## Limits and known gaps

- OpAMP over WebSocket isn't served, and Opsvorn doesn't offer packages, connection settings or
  custom messages.
- Runner configurations reach only runners that speak OpAMP; the Opsvorn runner doesn't have an OpAMP
  client yet, so discovered runners are inventory only.
- Telemetry volume counts spans and logs. Metrics aren't counted, so collectors show *Not counted*.
- Re-send relies on the agent re-applying a configuration it already has.
