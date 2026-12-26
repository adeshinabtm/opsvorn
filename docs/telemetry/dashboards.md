# Dashboards

A dashboard puts metrics, logs, event counts, APM spans and Opsvorn's own objects (monitors, SLOs, alerts) side by side on a 12-column grid. All widgets share one time range and template variables such as `$env` or `$service`. Data widgets use `POST /api/v1/telemetry/query`.

In **Opsvorn Agent → Create dashboard** or **Dashboards → Cloud operations**, start with CPU by host, log volume, change events by kind, trace latency by service and an error stream. The preset reads real workspace data, not samples. Open a widget menu to explore its data or create a monitor from the query.

| Path | Contents |
| --- | --- |
| `apps/server/src/shared/dashboards.ts` | Model and limits, variable substitution, scalar (reduce-then-formula) evaluation, grid layout maths and the presets. Shared with the web app as `@shared/dashboards` |
| `apps/server/src/api/dashboards.ts` | REST API under `/api/v1/dashboards` |
| `apps/web/src/pages/dashboards/` | List, dashboard page, grid, widgets, widget editor, variables and TV mode |
| `apps/server/scripts/dev-dashboards.ts` | In-memory dev server with 24 hours of data and seeded dashboards |
| `apps/server/test/dashboards.test.ts`, `dashboards-shared.test.ts` | API tests and unit tests for the shared model |

## Data model

### Dashboards

A dashboard is one row in `dashboards`. Its widgets and variables are stored as JSON documents.

| Field | Notes |
| --- | --- |
| `title`, `description`, `tags` | At most 200 characters, 2,000 characters and 20 tags |
| `defaultRange` | Relative range key used when the URL has no range: `15m`, `1h`, `4h`, `1d`, `7d`… (1 minute to 400 days) |
| `variables` | Template variables, at most 20 |
| `widgets` | At most 100 |
| `createdBy`, `createdAt`, `updatedAt` | `createdBy` is `{id, name}` or null. `updatedAt` is the optimistic-concurrency token |

### Widgets

A widget is `{id, type, title, layout: {x, y, w, h}, options}`. `id` is a short string (letters, digits, `_` or `-`; 32 characters at most). It must be unique within the dashboard. The server assigns ids to widgets that don't have one. A widget with an empty title gets an automatic one, such as a description of its first query.

| Type | Options | Min size, default size (w × h) |
| --- | --- | --- |
| `timeseries` | `queries`, `formulas`, `display` (`line`, `area`, `bars`), `stacked`, `yMin?`, `yMax?`, `unit?`, `legend` (`auto`, `bottom`, `hidden`), `markers` (`{value, label?, color}`, at most 10) | 3 × 4, 6 × 6 |
| `query_value` | `queries`, `formulas`, `reducer`, `unit?`, `precision`, `conditionalFormats` (`{comparator, value, color}`, at most 10), `sparkline` | 2 × 3, 3 × 4 |
| `toplist` | `queries`, `formulas`, `reducer`, `limit` (100 at most), `order` (`desc`, `asc`), `unit?` | 3 × 4, 4 × 6 |
| `table` | `queries`, `formulas`, `reducer`, `reducers?` (per query), `limit`, `sort` (`{by, order}`), `aliases` (column headers), `unit?` | 4 × 4, 6 × 6 |
| `log_stream` | `query` (log search), `columns` (besides time, status and message), `limit` | 4 × 4, 12 × 7 |
| `monitor_summary` | `query?` (matches monitor names and tags), `types?`, `statuses?`, `display` (`counts`, `list`, `both`) | 3 × 3, 6 × 5 |
| `slo` | `sloId` | 3 × 3, 4 × 4 |
| `alert_list` | `status` (`open`, `triggered`, `acknowledged`), `serviceId?`, `limit` | 3 × 4, 6 × 6 |
| `note` | `text` (Markdown, 10,000 characters at most), `align`, `color` | 2 × 2, 4 × 3 |
| `sql` | One of `sql` or a shared saved `queryId`, optional `params` and `limit` (1–10,000 rows) | 4 × 5, 6 × 7 |
| `plugin_datasource` | `pluginId`, `datasourceId`, `query`, optional `maxDataPoints` (1–5,000) | 4 × 4, 6 × 7 |
| `group` | `color`, `widgets`; for a powerpack `packId` and `values` instead of `widgets` | 4 × 3, 12 wide |
| `plugin_panel` | `pluginId`, `panelId` for an enabled panel that supports dashboard placement | 4 × 4, 6 × 8 |

In **Edit → Add widget → Workspace only**, choose a SQL table, plugin data source or plugin panel. Wait for the preview to load, add the widget and save the dashboard. SQL runs with viewer rights; matching dashboard variables supply `{{parameters}}`. Plugin queries substitute `$name` in string fields and require access to the plugin. Widget settings are part of dashboard JSON, including exports. Never put credentials in them.

These three widget types are for signed-in dashboards only. The server removes them from share links, embeds, snapshots and scheduled dashboard reports. They are not offered as notebook cells or integration-pack widgets.

Queries use `{name, source: 'metrics' | 'logs' | 'spans' | 'events', query, measure?, groupBy?, limit?, entryOnly?, hidden?}`. Events support `count` and use the Events explorer's filters. A widget has at most 10 queries and 10 formulas. Formulas such as `b / a * 100` must use at least one of the widget's queries. Colors are `green`, `amber`, `red`, `blue` and `gray`. Reducers are `avg`, `sum`, `min`, `max`, `last` and `overall`; see below.

Notes are rendered with React elements only, never raw HTML. They support headings, bold, italic, inline code, code blocks, lists, quotes, rules and links. Links must be `http(s)` URLs or same-site relative paths. Bare URLs become links too.

### Scalar widgets: reduce, then apply formulas

Query values, top lists and tables show one number per group. As in Datadog, each query is reduced over the whole time range first, and formulas are then evaluated on the reduced values. With `sum`, `b / a * 100` (errors over hits) is the error rate of the whole range, not a sum of per-bucket rates.

`overall` gives each query's value for the whole range: counts are added up, and a percentile, an average, unique values or an error rate are measured over all matching logs or spans at once. Metrics are averaged. It is the default when a widget has log, span or event queries. Widgets with only metrics default to `avg`.

- The web app asks the seam for every query's series, including hidden queries, and sends no formulas. It then evaluates formulas itself with `scalarOutputs` from `@shared/dashboards`, which uses the seam's formula parser.
- A table can reduce each query differently: `reducers: {c: 'avg'}` averages the p95 latency of each interval while hits and errors are summed with `reducer: 'sum'`. With `overall`, no column needs its own reducer. A formula column has no value for a group that is missing from one of its queries.
- A query value with `overall` measures logs, spans and events without groups. Otherwise it first merges each query's groups point by point, using its reducer: `sum` adds them, `min` and `max` keep the smallest or largest, and `avg` and `last` average them. The merged series is then reduced to one number. Its sparkline (`scalarTrend`) applies the formulas point by point.
- The number a query value shows is its first formula, or its first visible query when it has no formulas.
- `per_second(a)`, `per_minute(a)` and `per_hour(a)` turn counts into rates: requests per minute, whatever the time range. In a chart they divide by the length of each interval (the last one counts as far as it has come), after `sum` or `overall` by the length of the whole range.

Formulas understand `+ - * /`, parentheses and the functions `abs`, `sqrt`, `log2`, `log10`, `min(a, b)`, `max(a, b)`, `default_zero` (0 where there is no value), `per_second`, `per_minute` and `per_hour`.

Timeseries widgets send their formulas to the seam, which evaluates them point by point.

## Template variables

A variable is `{name, tag, source, metric?, default}`.

- `name` matches `^[a-z][a-z0-9_]{0,30}$`. Queries and titles use it as `$name`.
- `source` is `metrics`, `logs`, `spans` or `events`. `tag` is the tag (metrics) or field (other signals) whose values the variable offers.
- `metric` is optional and only used with metrics: it limits the offered values to that metric's series.
- `default` is the value used when the URL has none. `*` means all values.

### Substitution

`applyVariables(text, source, values)` replaces the variables in a query:

- Metric filters: `avg:system.cpu.user{env:$env,host:$host}` with `env=prod` and `host=*` becomes `avg:system.cpu.user{env:prod}`. A filter that ends up empty becomes `{*}`. Variables in `by {…}` are left alone.
- Log and span searches: `service:$service env:$env status:error` with `service=*` and `env=prod` becomes `env:prod status:error`. A term set to `*` is removed with its `AND` or comma. Inside an `OR`, it makes the whole group always true, so the group is removed. In `env IN ($env, prod)`, a `*` value removes the whole `IN` term.
- Values are quoted when the language needs it. For example, a value with a space becomes `"us east"`.

Titles use `applyTitleVariables`, which inserts the selected value as written (`APM service: $service` → `APM service: checkout`). Unknown variable names are left as they are.

### Values

The variable bar has one searchable dropdown per variable, with "All (*)" and free-text entry. The options come from `GET /dashboards/variable-values`:

- Metrics read the tag catalog. Values are ranked by series count and can be limited to one metric.
- Logs and spans run a seam query `{source, query: '', groupBy: [tag], measure: {agg: 'count'}, limit: 100}` over the selected range, and rank values by event count.

Selected values are kept in the URL as `?var_<name>=<value>`. A value equal to the variable's default is left out of the URL. Clicking a top list or table row whose group tags match variables sets those variables. For example, clicking a `service:payments` row sets `$service` to `payments`. Clicking the selected row again puts those variables back to their defaults.

## Groups and powerpacks

Groups collect widgets in a box. Powerpacks reuse the same group on many dashboards.

### Groups

A group is a widget that holds other widgets under one title and color.

- Choose **Add widget → Group**, or open a widget’s menu and choose **Put in a new group**. The same
  menu moves widgets into another group and out again.
- Widgets inside a group are moved, resized, copied and edited like any other. The group is always
  as high as its widgets need, and what is below moves with it.
- **Take the group apart** puts the widgets back on the dashboard. Deleting a group deletes its
  widgets.
- A group can’t contain another group. Widget ids are unique across the whole dashboard.

### Powerpacks

A powerpack is a saved group with its own variables. Build the golden signals of a service once,
add them to every service dashboard, and change them in one place.

1. Open a group’s menu and choose **Save as powerpack**, or create one on the **Powerpacks** page.
   Variables the widgets use become the powerpack’s variables.
2. On another dashboard, choose **Add widget → Powerpack**. For every variable, enter a fixed value
   (`payments`) or follow a variable of the dashboard (`$service`).
3. To change it everywhere, edit the powerpack. Dashboards that have it show the new widgets the next
   time they load; the values each dashboard chose stay.

**Unlink from powerpack** turns the group on one dashboard into an ordinary group with its own
widgets. Deleting a powerpack does the same on every dashboard that has it, so no dashboard loses a
chart.

Shared links, embeds, snapshots and scheduled reports show the powerpack as it is now. The version
history of a dashboard records the widgets as they were.

| Limit | Value |
| --- | --- |
| Widgets in a powerpack | 40 |
| Groups in a group or powerpack | none |
| Who can view / change powerpacks | viewers / responders and up |

A dashboard refers to a powerpack from a group. Its widgets are filled in when the dashboard is read, so they are not stored with it:

```json
{
  "id": "signals",
  "type": "group",
  "title": "Golden signals",
  "layout": { "x": 0, "y": 0, "w": 12, "h": 6 },
  "options": { "packId": "1f0c…", "values": { "service": "$service" } }
}
```

## Layout

The grid has 12 columns. A row is 44 px tall and the gap is 12 px, so a widget `h` rows tall is `h × 56 − 12` px high. Under 768 px wide, widgets stack in one column in reading order.

The layout functions are pure and live in `shared/dashboards.ts`:

| Function | What it does |
| --- | --- |
| `compactLayout` | Vertical compaction. In top-to-bottom, left-to-right order, each widget floats up until it touches one above it. Widgets that overlap one already placed are pushed below it |
| `moveWidget` | Moves or resizes one widget, then resolves collisions. When moving, a widget the target covers hops above it if there is room there; otherwise it is pushed down. The result is compacted |
| `firstFreeSpot` | The top-left-most free spot for a new widget, or below everything when the grid is full |
| `clampLayout` | Snaps a layout to whole cells within the grid and the type's size limits |

The server compacts layouts on every write, so a stored dashboard never has overlaps or gaps above a widget.

## API

All routes are under `/api/v1`. Reads need the viewer role and writes need the responder role. Every write is audited (`create`, `update`, `delete`, `clone`, `import`). Validation errors are `400 {error}`. The message names the widget and field, for example `Widget 3 "CPU": layout x + w must be at most 12`.

| Route | Description |
| --- | --- |
| `GET /dashboards?q=&tag=&limit=` | `{dashboards: [{id, title, description, tags, widgetCount, createdBy, createdAt, updatedAt}]}`, most recently updated first. `q` matches the title and description. `limit` defaults to 500 (1,000 at most) |
| `POST /dashboards` | Creates a dashboard from `{title, description, tags, defaultRange, variables, widgets}` and returns it |
| `GET /dashboards/:id` | The full dashboard |
| `PUT /dashboards/:id` | Full replace. The body also carries the `updatedAt` it was based on (see below) |
| `DELETE /dashboards/:id` | `{ok: true}` |
| `POST /dashboards/:id/clone` | Creates "Copy of …" and returns it |
| `POST /dashboards/import` | Creates a dashboard from exported JSON and gives every widget a new id |
| `GET /dashboards/variable-values?source=&tag=&metric=&q=&from=&to=` | `{values: [{value, count}], warnings}`, at most 100 values. `count` is a popularity hint. `q` filters the values. For logs and spans, the range defaults to the last hour |
| `GET /powerpacks` | Powerpacks with their widget types and the number of dashboards that have them |
| `POST /powerpacks` | Creates one from `{name, description, tags, variables, widgets}` |
| `GET /powerpacks/:id` | The powerpack and the dashboards that have it |
| `PUT /powerpacks/:id` | Full replace with the `updatedAt` it was based on; `409` when that is outdated |
| `DELETE /powerpacks/:id` | `{ok, dashboards}`. The dashboards keep their own copy of the widgets |
| `POST /dashboards/widget-data` | `{widget, from, to, values}` → `{data}`: run a validated SQL or plugin widget via the registered data runner (`400` for types without one). Requires telemetry read access; plugin access and team restrictions are also checked. |

### Where widgets get their data

Query widgets call `POST /telemetry/query`, log streams `POST /logs/search`, and SQL and plugin widgets `POST /dashboards/widget-data`. Status widgets use the monitor, SLO and alert APIs. A `WidgetDataProvider` supplies scoped fetches for shared dashboards; status widgets use public snapshots. Container widgets keep their children in `options.widgets`; `flattenWidgets` lists every widget of a dashboard, nested ones included.

### Counts that are reported once a minute

Cloud providers and most SDKs report counters every minute or less often. A graph that is free to choose its step uses one that holds whole reports, so such a counter doesn't drop to zero between them. With a fixed, finer step the points between reports stay empty, and only a missed report reads as zero. Monitors use the same rule.

### Concurrent edits

`PUT /dashboards/:id` succeeds only if the body's `updatedAt` equals the stored one. The check and the update happen in one conditional `UPDATE`. On a mismatch, the server answers `409` with `{error, dashboard}`, where `dashboard` is the current version. The editor then compares the two versions and offers "Reload their version" (dropping your changes) or "Overwrite with mine". Every successful save moves `updatedAt` forward by at least one millisecond.

While you edit, the page also warns "Someone saved a newer version" as soon as it sees one, before you save.

Export (in the list and on the dashboard page) downloads `{title, description, tags, defaultRange, variables, widgets}` as JSON. Import accepts the same shape, pasted or from a file.

## The UI

### List (`/dashboards`)

The list has search, a tag filter and an All / Favorites switch. Favorites are stars kept in `localStorage` under `opsvorn.dashboards.favorites`, and they are pinned to the top. The columns are name, tags, widgets, author and last update. Clicking a tag filters by it. "New dashboard" offers a blank dashboard, the presets and Import JSON. Each row can be opened, cloned, exported or deleted (with a confirmation).

### Dashboard (`/dashboards/:id`)

The URL holds everything that defines the view:

| Parameter | Meaning |
| --- | --- |
| `t=4h`, or `from=&to=` (epoch ms) | Time range. Without either, the dashboard's `defaultRange` is used |
| `var_<name>=` | Selected variable values |
| `refresh=off\|10s\|1m\|5m` | Auto-refresh. The default is `30s`. It only applies to relative ranges and pauses while the tab is hidden |
| `tv=1` | TV mode |
| `edit=1` | Opens the dashboard in edit mode (for responders). It is removed from the URL once read |

Each data widget sends one seam request with variables substituted. It asks for about one bucket per 4 px of widget width (`maxPoints`), with a bucket size picked from a fixed ladder (10 s, 20 s, 30 s, 1 m, 2 m, 5 m…). Widgets show their own loading, error and "No data in this time range" states. Seam warnings appear as an amber icon in the widget header.

Interactions:

- Drag across any timeseries to zoom the whole dashboard to that range.
- Crosshairs are synced across timeseries widgets.
- Click a legend item to show only that series.
- Clicking a top list or table row sets matching variables (see above). The selected row is highlighted.
- Series grouped only by `status` get status colors: critical, error and 5xx in red; warning and 4xx in amber; info and 3xx in blue; ok and 2xx in green; debug and trace in gray.

The header has Edit (for responders), TV mode and a menu with Clone, Export JSON, Copy link and Delete dashboard. Each widget has a menu with Edit, Duplicate, Expand, View in explorer, Create monitor, Copy JSON and Delete. Viewers get only Expand, View in explorer and Copy JSON. Expand opens one widget in a large modal.

### Edit mode

Edit mode adds a toolbar with Add widget, the dashboard's default range, Discard and Save. Ctrl/⌘+S also saves. In edit mode you can:

- Drag a widget by its header. A dashed placeholder shows where it will land, other widgets make room, and the page scrolls near the top or bottom edge. Esc cancels the drag.
- Resize a widget from its bottom-right corner.
- Move a focused widget with the arrow keys, or resize it with Shift + arrow keys. Screen readers announce the new position.
- Add widgets from a palette of types. A new widget goes to the first free spot and its editor opens.
- Edit the title, description and tags in place.
- Edit the template variables in a dialog that shows how many widgets use each one. Renaming a variable also rewrites its `$name` references in the widgets.

While there are unsaved changes, closing or reloading the tab asks first, and so does in-app navigation to another page. The browser's Back button is not guarded.

### Widget editor

The editor is a large modal with a live preview at the top. The preview uses the same renderer as the dashboard, with the dashboard's range and variables. Below the preview:

- Each query has a source switch (Metrics, Logs, APM spans).
  - Metric queries reuse the metrics explorer's query row, with a builder and a code mode.
  - Log and span queries have a search box, a measure, group-by fields and a limit. The measure is a count, an error rate, or an aggregate of a field such as p95 of `@duration`. Span queries can be limited to entry spans.
- Formulas have aliases.
- Display options depend on the widget type.

Query and formula errors from the seam are shown next to the query or formula that caused them.

### TV mode

`?tv=1` shows the dashboard in a fixed full-screen overlay, without edit controls. It has a large title, the range and variable values, and a clock. It refreshes every minute. A button uses the browser's Fullscreen API, and Esc leaves TV mode.

## Links to and from other features

| Link | Format |
| --- | --- |
| View in explorer | Metrics: `/metrics?q=<expression>&from=&to=`. Logs: `/logs?q=<search>&from=&to=`. Spans: `/apm/traces?q=<search>&from=&to=` |
| Create monitor | `/monitors/new?type=metric\|log\|apm&def=<encodeURIComponent(JSON.stringify({queries, formula?}))>`. Variables are already substituted. `formula` is the widget's first formula |
| Log stream widget | `POST /api/v1/logs/search` with `{query, from, to, limit, sort: 'desc'}`, which returns `{logs, nextCursor}`. A 404 shows "Logs are not available yet" |
| Monitor summary, SLO and alert list widgets | Read Opsvorn's own API through the shared hooks `useMonitors`, `useSlo` and `useAlerts`. Rows link to `/monitors/<id>`, `/slos/<id>` and `/alerts/<id>` |

## Presets

| Preset | Variables | Widgets |
| --- | --- | --- |
| Synthetics overview | `$monitor` (metrics, from `synthetics.check.up`) | Monitor status counts, availability, check duration by monitor, open alerts, the monitor list and the least available monitors |
| APM service | `$service`, `$env` (spans) | Requests, error rate (`b / a * 100`), p95 latency and errors with conditional colors; hits, error rate and p95 latency by resource; the slowest resources and a resources table |
| Logs overview | `$service`, `$env` (logs) | Logs by status (stacked bars), top services and a stream of the latest errors |
| Host metrics | `$env`, `$host` (metrics, from `system.cpu.user`) | Current CPU, memory (`a / b * 100` of used over total), load and disk with conditional colors; CPU, memory, load and disk by host; the busiest hosts and a hosts table |
| LLM apps | `$ml_app`, `$env` (metrics, from `llm.requests`) | Spend, model calls, error rate (`a / b * 100`) and tokens; spend by app, calls by model, p95 latency by model, spend by model, tokens by app and an apps table |

The synthetics preset reads `synthetics.check.up` (1 or 0) and `synthetics.check.duration` (ms), tagged by `monitor`. The host preset reads `system.cpu.user`, `system.mem.used`, `system.mem.total`, `system.load.1` and `system.disk.used`, tagged by `host` and `env`. The LLM preset reads the `llm.*` metrics that LLM Observability emits (see [llm.md](llm.md#metrics-monitors-and-budgets)); values in `USD` are shown as dollars.

## Dev server

```sh
pnpm build   # the server serves apps/web/dist
PORT=3996 pnpm --filter @opsvorn/server exec tsx scripts/dev-dashboards.ts
```

This starts Opsvorn on an in-memory database and signs up `dev@example.com` / `opsvorn-dev-pass`. It also seeds:

- 24 hours of real metrics for 6 hosts (prod and staging) and 5 services, written with the metrics store and kept live every 10 seconds. The data includes a bad half hour for payments (errors and latency up), a slow spell for search and a CPU spike on `web-3`.
- Fake logs and spans, answered through the telemetry query override. Metric queries still go to the real store.
- HTTP monitors, two SLOs and three alerts (one acknowledged).
- The presets and an "Acme production" dashboard that uses every widget type.

## Known limitations

- A negated term (`-env:$env` or `NOT env:$env`) whose variable is `*` is dropped instead of matching nothing. Metric filters need `tag:$var`; a bare `{$env}` is not supported.
- Formula outputs have no unit of their own. They use the widget's unit when it has one, and are shown as plain numbers otherwise.
- The browser Back button is not guarded against losing unsaved edits.
