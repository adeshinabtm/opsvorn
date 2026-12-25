# Changelog

Notable changes to Opsvorn. Versions follow [Semantic Versioning](https://semver.org). Until 1.0, a minor version may change behavior; the entry says so.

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
