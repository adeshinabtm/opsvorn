# Integrations catalog

The integrations catalog at `/integrations` is where a team connects a technology to Opsvorn. It holds 97 entries: 67 **packs** and 30 **tiles**. A pack covers one technology, such as PostgreSQL, NGINX, Kafka, AWS Lambda or OpenAI. It bundles four things:

- setup guides for every way that technology's data can arrive;
- the metrics it reports, under each naming scheme;
- log pipelines with sample lines;
- dashboards and monitors that install in one click.

A tile is a catalog entry for a feature built into Opsvorn, such as Slack notifications, GitHub CI visibility or Jaeger traces. Tiles have guides and a link but nothing to install.

Three things make the catalog more than a list:

- **Detection.** Every minute Opsvorn checks which technologies are sending data and marks them as Detected. It shows where the data comes from: hosts, services, environments, log sources, traces and cloud accounts.
- **Lifecycle.** Install, reinstall, upgrade and uninstall are idempotent. They track every resource they create, so edits your team makes are kept.
- **Integration health.** An installed pack shows whether its data still arrives. When data stops, Opsvorn can page the service's on-call.

## Where the code lives

| Path | Responsibility |
|---|---|
| `apps/server/src/telemetry/packs/model.ts` | The definition format, as a zod schema. Built-in packs and custom `opsvorn-pack.json` files share it. |
| `telemetry/packs/catalog/<category>/<pack>.ts` | One file per built-in pack or tile. These are plain data with no I/O, and each is registered in `catalog/index.ts`. |
| `telemetry/packs/build.ts` | Authoring helpers: metric builders, widget rows, monitor builders and guide templates. |
| `telemetry/packs/render.ts` | Renders a pack for a naming scheme and install options into dashboard bodies, monitor bodies and pipelines. |
| `telemetry/packs/validate.ts`, `validate-cli.ts` | Deep validation: the schema plus render checks for every scheme, query parsing, layout overlaps and sample parsing. |
| `telemetry/packs/registry.ts` | Built-in packs, which are parsed once, and custom packs from the `custom_packs` table, which are cached for a minute. |
| `telemetry/packs/detect.ts` | Detection. It scans telemetry and stores the results in `pack_state`. |
| `telemetry/packs/install.ts` | Install, upgrade planning, upgrade, uninstall, and the no-data alert. |
| `telemetry/packs/health.ts`, `runtime.ts` | Health states, no-data settings, and the leader loop that runs detection, auto-install and the no-data check. |
| `apps/server/src/api/packs.ts` | The REST API. |
| `apps/server/src/shared/packs.ts` | Types and constants shared with the web app. |
| `apps/web/src/pages/integrations/*` | The catalog page, the pack page (Overview, Setup, Data, Dashboards, Monitors and Health tabs) and the install, upgrade, uninstall and import dialogs. |

## Naming schemes

The same PostgreSQL server reports `postgresql.connections` through the Datadog Agent, `postgresql.backends` through the OpenTelemetry Collector, and `pg_stat_database_numbackends` through postgres_exporter. Each pack is written in one canonical scheme (`canonical`, which defaults to `datadog`). It lists every other scheme's names in the metric's `aliases`:

```ts
gauge('postgresql.connections', 'connection', 'Active backend connections, per database.', {
  otel: 'postgresql.backends',
  prometheus: 'pg_stat_database_numbackends',
}, true),
```

An alias can also change how a metric is read:

- **`type`**: a Prometheus counter arrives as a `count`, where the Datadog Agent reports a `rate`.
- **`scale`**: converts units. For example, `1e-9` turns OpenTelemetry nanoseconds into seconds.
- **`filter`**: narrows a shared metric, as in `postgresql.operations{operation:ins}`.

`tagMap` renames tags per scheme. For example, `{ otel: { db: 'postgresql.database.name' } }`.

When rendering for a scheme, Opsvorn rewrites every metric query, widget, variable and monitor. A widget or monitor that needs a metric the scheme lacks is dropped, and the install result lists it as skipped. Detection reports which scheme the data arrives in, and the install dialog preselects that scheme.

Filtered aliases can leave a timeseries widget with several series of one metric, such as OpenTelemetry's `nginx.connections_current` split by `state`. Those series would share a legend label, so the renderer shows them through formulas named after the tags that differ, for example `sum:nginx.connections_current{state:reading}`.

## Detection

Detection runs on the leader every minute, first five seconds after start. You can also start it with `POST /packs/refresh` or the "Check now" button. It reads a snapshot of the last 24 hours:

- **Metrics** are matched by name in every scheme the pack supports, plus `detection.metricPrefixes`. Metrics marked `shared`, such as `process_*` or `system.*`, never detect a pack by themselves.
- **Logs** are matched by `source`. The scan is incremental and reads at most 50,000 rows each time.
- **Traces** are matched by the `db.system` and `messaging.system` values on client spans, by SDK languages and by span service names.
- **Hosts** are matched by agent platform and source. For example, `hostPlatforms: ['windows']` detects Windows.
- **Cloud** detection happens when an AWS, GCP or Azure account of that provider is connected.

The result is stored in `pack_state.detection`. It holds the scheme, last data, and counts and samples of hosts, services, envs and log sources. Page views read it and never scan telemetry. A pack is **Detected** when any signal arrived within 24 hours.

## Installing

`POST /packs/:id/install` renders the pack and creates its resources through the owning areas' own code paths, so the same validation applies:

- dashboards through `parseDashboard` in `api/dashboards.ts`;
- monitors through `createMonitorService`;
- log pipelines through the pipeline validation in `telemetry/logs`.

The install options are:

- **`scheme`**: the naming scheme to render for.
- **`env`, `service` and `tagFilter`**: scope every query. `env` also becomes the dashboards' default `$env`.
- **`dashboards` and `monitors`**: which keys to install. By default that is every dashboard and the recommended monitors.
- **`pipelines`**: whether to install the log pipelines.
- **`serviceId` and `channelIds`**: who the monitors page and notify.
- **`monitorsEnabled`**: whether monitors start enabled.
- **`overwrite`**: on reinstall, reset resources the team edited.

Every installation row records each resource it created, with a hash of the body that was written:

- a resource whose hash still matches is **as installed**, and reinstalls and upgrades update it freely;
- a resource that was edited since is **modified**, and is kept unless `overwrite` is set;
- a resource someone deleted is **missing**, and a reinstall recreates it.

Upgrades follow the same rules. `GET /packs/:id/upgrade` returns the plan for every resource: `add`, `update`, `remove`, `recreate` or `keep`. `POST /packs/:id/upgrade` applies it.

`POST /packs/:id/uninstall` deletes the resources the pack still owns. If any resource was edited, it answers 409 with the list. The caller then passes `keep` (the ids to detach and leave in place) or `force`.

Turn on **Auto-install** on a pack's Overview to install it, with default options, the first time it is detected.

## Health and no-data paging

Every installed pack has a health state:

- **healthy**: its data arrived in the last 15 minutes, or 45 for cloud packs, because cloud metrics are polled late;
- **stale**: data arrived before, but not within that window;
- **waiting**: no data has arrived yet.

The Health tab shows when each signal was last seen and the state of each installed monitor.

No-data paging is on by default. The default threshold is 30 minutes, or 60 for cloud packs, and you can set anything from 10 minutes to 7 days. When an installed pack sends nothing for that long:

1. The runtime opens an alert on the chosen service. That service is the one the monitors page through, unless you pick another, and the alert uses the chosen severity.
2. The service's escalation policy pages its on-call.
3. The alert resolves itself when data returns, when paging is turned off, or when paging moves to another service.

If no service is chosen, health still turns stale but nobody is paged. Change these settings with `PUT /packs/:id/settings`.

## Custom packs

An `opsvorn-pack.json` file is a pack definition in JSON. It has the same format as the built-in packs, with every default written out. You can manage them in the UI or through the API:

- **Validate**: "Import pack" in the UI, or `POST /packs/validate` (responder). This returns errors and warnings with JSON paths.
- **Import**: `POST /packs/import` (admin). Re-importing a pack with the same id needs `?replace=true`. A custom pack can't reuse a built-in pack's id.
- **Export**: `GET /packs/:id/export` downloads any pack, built-in or custom, as JSON. Exporting a built-in pack is the quickest way to start a new one.
- **Delete**: `DELETE /packs/:id` removes a custom pack once it's uninstalled.

## Adding a built-in pack

1. Create `apps/server/src/telemetry/packs/catalog/<category>/<id>.ts` and export `definePack({...})` (or `defineTile` for a built-in feature). Small complete examples: `os/ntp.ts`, `databases/memcached.ts`; a full one: `databases/postgresql.ts`.
2. Fill in the definition:
   - **Metrics**: use `gauge`, `rate`, `count` and `dist`. Mark the headline metric as key (the last argument), and add aliases for the other schemes.
   - **Guides**: use `ddGuide`, `otelGuide`, `promGuide`, `agentGuide`, `tracerGuide`, `sdkGuide`, `fileLogsGuide` or `cloudGuide` rather than raw steps. Snippets may use these placeholders:
     - `{{baseUrl}}`, `{{intakeHost}}`, `{{intakePort}}`, `{{logsNoSsl}}`, `{{statsdHost}}` and `{{statsdPort}}`, which the server fills in;
     - `{{ingestKey}}`, which the browser fills in once the user creates or pastes a key.
   - **Logs**: write the pipeline `processors` and real `samples`, plus `expect` for the fields each sample must parse into.
   - **Dashboards**: build them with `board({ rows: [row(h, qv(...), ts(...), top(...))] })`. Rows are laid out on the 12-column grid automatically.
   - **Monitors**: build them with `metricMonitor`, `formulaMonitor`, `logMonitor` or `apmMonitor`. Each gets a `msg(...)` that says what to check.
   - **Detection**: add hints for signals the metric names don't cover, such as log sources, `dbSystems`, `languages` or `hostPlatforms`.
3. Register it in `catalog/index.ts`.
4. Validate it:

   ```sh
   pnpm --filter @opsvorn/server exec tsx src/telemetry/packs/validate-cli.ts --warnings
   ```

   This checks every built-in pack. Pass file paths to check `opsvorn-pack.json` files instead.
5. Run `test/packs.test.ts` and `test/packs-install.test.ts`. It checks the following for every pack and every scheme:
   - the pack validates;
   - each dashboard, monitor and pipeline is accepted by the real APIs;
   - no two series in a timeseries widget share a legend label;
   - each log sample parses into its `expect`ed fields;
   - install, upgrade and uninstall are idempotent.

Bump `version` when you change a pack. Installed copies then show "Upgrade to vX" along with the plan.

## REST API

All routes are under `/api/v1`.

| Route | Role | |
|---|---|---|
| `GET /packs` | viewer | Every pack summary, with counts, detection, installation and health. |
| `POST /packs/refresh` | responder | Run detection now, then list. |
| `GET /packs/:id?scheme=` | viewer | Detail: guides with placeholders filled, metrics and logs with live status, previews, installation. |
| `GET /packs/:id/health` | viewer | Signals, monitors, no-data settings and the open no-data alert. |
| `GET /packs/:id/export` | viewer | The definition as `opsvorn-pack-<id>.json`. |
| `POST /packs/validate` | responder | Validate a definition. |
| `POST /packs/import?replace=` | admin | Import a custom pack. |
| `POST /packs/:id/install` | admin | Install or reinstall with options. |
| `GET /packs/:id/upgrade`, `POST /packs/:id/upgrade` | viewer, admin | Plan, then apply an upgrade. |
| `POST /packs/:id/uninstall` | admin | Uninstall (`keep`, `force`). |
| `PUT /packs/:id/settings` | admin | `autoInstall` and `noData`. |
| `DELETE /packs/:id` | admin | Delete an uninstalled custom pack. |
