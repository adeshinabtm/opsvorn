# Changelog

Notable changes to Opsvorn. Versions follow [Semantic Versioning](https://semver.org). Until 1.0, a minor version may change behavior; the entry says so.

## 0.3.1

### Fixed

- With millions of logs, several people watching busy dashboards could stop alerts from being
  created for minutes. Paging and alert creation now keep database capacity separate from dashboard
  reads; identical charts share work and large group scans are bounded. Leaving a dashboard stops
  its outstanding reads, not writes.
- Query monitors keep their configured schedule, page once after three consecutive evaluation
  failures and resolve that alert on recovery. Connection waits are shown separately from query
  time. Metric monitors now accept exact millisecond windows, and chart top lists keep the requested
  timestamp. Long log tokens no longer slow fingerprinting.
- Bundled PostgreSQL gets 256 MiB of shared memory in Compose and Helm so parallel charts do not
  fail on large tables. Existing Compose users need the new `docker-compose.yml` to get this.

PostgreSQL defaults to 10 connections (`OPSVORN_DB_POOL_MAX`, 1–100). Dashboard, report and search
queries default to 120 seconds (`OPSVORN_QUERY_TIMEOUT_MS`; `0` disables it).

## 0.3.0

### Added

- **[Live debugger](docs/live-debugger.md)** for Node.js and Python: add a log message or a metric to a line
  of running code, with a condition and the variables of that moment. Nothing is deployed or restarted, and
  values that look like passwords or keys never leave the process. Needs version 0.2.0 of the SDK.
- **[Workload protection](docs/security/workload.md)**: the agent watches the programs, important files, open
  ports and kernel modules of Linux machines. 23 detection rules open security signals and page for the
  serious ones. Alerts of Falco are read as well.
- **[What changed](docs/telemetry/events.md#what-changed-on-alerts-and-incidents)** on every alert and
  incident: deployments and other changes from the hours before it began, those of the affected services
  and the services they call first.
- **[Mobile app tests](docs/synthetics.md#mobile-app-tests)** for Android and iOS through Appium or a
  device cloud, with steps, screenshots, private locations and CI build overrides.
- The public demo can search alerts and a recorded sample of logs and events without a server.

### Fixed

- Paging and snoozing handle concurrent changes and escalation more reliably; alert lists show snoozed
  alerts and count merged events correctly.
- The web demo and setup guides use Opsvorn’s own examples and make existing integrations easier to
  distinguish from native products.
- Mobile runs keep screenshots and retry the selected device; database monitoring no longer silently
  caps configured names, and overlapping RUM frustration signals are not counted twice.

## 0.2.0

### Added

- **[Quality gates](docs/quality-gates.md)** stop a commit that breaks your rules before it ships, and tell
  you within minutes when a new version makes things worse. Rules cover tests, code coverage, code
  security, synthetic tests, version comparisons, monitors and error budgets; a failed deployment can
  start a workflow that rolls back.
- **Code coverage** of every repository, commit and pull request, from eight report formats.
- **[Import from Splunk](docs/migrating.md#splunk):** alerts and dashboards, with their searches translated,
  from files or straight from the server.
- **[Import from Dynatrace](docs/migrating.md#dynatrace):** metric events, anomaly detectors, dashboards of
  both kinds and synthetic monitors, with metric selectors and DQL translated.
- **[Import from New Relic](docs/migrating.md#new-relic):** alert conditions, dashboards and synthetic monitors,
  with NRQL translated and scripted API and browser tests turned into steps.
- `opsvornctl junit`, `opsvornctl coverage` and `opsvornctl gate` for CI jobs.
- Formulas in widgets and monitors have `per_second(a)`, `per_minute(a)` and `per_hour(a)`: requests per
  minute from logs and traces, whatever the time range. The importers use them where the other tool
  showed a rate.

### Changed

- A phrase in quotes in log search also finds paths and addresses, such as `"/api/cart?id="`.
- Notes in dashboard reports and shared dashboards show the values of the dashboard's variables.

### Fixed

- Python SDK 0.1.1: a process that forks while the SDK makes its first connection, as gunicorn with
  `preload_app` and Celery can, no longer leaves a child that never reports, or on macOS one that crashes.
- Searches such as `@user.roles:admin` find logs, spans and events whose attribute is a list with that value,
  as pipelines, live tail and monitors on incoming data already did.
- Switching LLM interaction scopes no longer renders span rows as traces, and leaving the workflow
  builder no longer treats a browser scroll promise as a React cleanup.

## 0.1.0

The first open-source release, under the [Apache License 2.0](LICENSE). Everything is included: there
are no plans, prices or limits.

### Added

- **[Event correlation](docs/event-correlation.md)** puts the alerts of one problem into one group across
  services, pages once for all of them and shows where it probably started. Rules can use the dependencies
  between services, shared tags or patterns found in your alert history.
- **Groups and powerpacks** keep dashboards in order: [collect widgets in a group, and reuse a group on
  many dashboards](docs/telemetry/dashboards.md#groups-and-powerpacks).
- **Importers for Grafana, Prometheus and Datadog.** [Moving from another tool](docs/migrating.md)
  converts dashboards, alert rules, monitors and synthetic tests, with their queries translated, from
  files or straight from the server.
- Notification messages can have [parts for some groups only](docs/telemetry/monitors.md), with
  `{{#is_match}}` and `{{#is_exact_match}}`.
- **Create monitor** on the logs, traces, metrics, events and errors pages turns the search you are
  looking at into a monitor.
- **A demo in the browser.** [The web demo](docs/web-demo.md) replays a recorded workspace; `pnpm demo`
  runs the full one.
- **A Helm chart for the server**, and an [installation guide](docs/self-hosting.md) for Docker Compose,
  Kubernetes and a plain host.
- **Encryption at rest** for credentials when `OPSVORN_SECRET` is set.
- **Failover** between two or more servers that share a PostgreSQL database.
- TLS monitors can trust a private certificate authority.
- Event searches understand `AND`, `OR`, `NOT` and parentheses, like log and trace searches.
- Metric queries have [`histogram_quantile`, `age` and `combine`](docs/telemetry/metrics.md): percentiles
  from Prometheus histogram buckets, the time since a timestamp such as a boot time or a last backup, and
  sums, averages or extremes over the series of an expression.

### Changed

- When a grouped alert's parent recovers by itself while the alert is still open, the alert now starts
  paging after five minutes. It used to be resolved with its parent.
- The embedded database runs in its own thread, so heavy queries no longer hold up requests.
- Counters that are reported once a minute or less often no longer drop to zero between reports on
  graphs, and monitors no longer read those gaps as zero.
- A log or trace count monitor that finds nothing is healthy, unless it alerts on low counts.
- **Log and trace monitors, and dashboard values, measure percentiles, averages, unique values and error
  rates over the whole time range.** They used to add up or average the values of short intervals, so a
  quiet minute counted as much as a busy one. Monitors that added them up are corrected during the
  upgrade; check their thresholds.

### Upgrading from Vigil

Opsvorn was developed under the name Vigil. An existing installation upgrades in place:

- `VIGIL_*` settings still work. `OPSVORN_*` wins when both are set.
- Clients and agents that send `x-vigil-*` headers still work.
- Documents with `vigil.dev/…` versions and annotations are read as `opsvorn.com/…`.
- The first start renames what is stored in the database. Take a backup before upgrading.

A few things use the new name from now on. Update what depends on them:

- Opsvorn's own Prometheus metrics start with `opsvorn_`, and its webhooks carry `x-opsvorn-*` headers.
- Everyone signs in again once, because the session cookie has a new name.
- Domain checks for status pages and load tests look for the new DNS record and file names.
- The SDK packages are `@opsvorn/sdk-node` and `opsvorn-sdk` (`import opsvorn_sdk`).
