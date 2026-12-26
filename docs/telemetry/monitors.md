# Query monitors

Query monitors watch telemetry instead of probing an endpoint. A metric, log, event or APM monitor evaluates one or more queries on a schedule, reduces the result over a time window, compares it with thresholds and pages through the same pipeline as uptime monitors: services, escalation policies, on-call schedules and notification channels. Error tracking monitors alert on error issues, and composite monitors combine other monitors with a boolean expression. They all live in the Monitors section next to the uptime and synthetic checks.

| Path | Contents |
| --- | --- |
| `apps/server/src/shared/monitorquery.ts` | Types, defaults, validation, condition text, notification templates, composite expressions (`@shared/monitorquery` in the web app) |
| `apps/server/src/shared/monitorquery-eval.ts` | Pure evaluation: windows, reducers, change/anomaly/forecast/outlier, the per-group state machine, summaries |
| `apps/server/src/engine/querymonitor.ts` | Runs evaluations through the query seam, persists group states and results, opens and resolves alerts, preview, error issue provider, `QueryMonitorRunner` |
| `apps/server/src/checks/index.ts` | zod schemas for the five config types |
| `apps/server/src/engine/scheduler.ts`, `ingest.ts`, `alerts.ts` | Scheduling, result ingestion and alert helpers shared with uptime monitors |
| `apps/server/src/api/monitors.ts` | `/monitors/preview`, `/monitors/:id/groups` and the telemetry parts of the monitor CRUD |
| `apps/web/src/pages/monitors/query/` | The monitor form steps, live preview, chart and the detail page panels |

## Monitor types

| Type | Label | Evaluates | Groups |
| --- | --- | --- | --- |
| `metric` | Metric | Metric expressions (`avg:system.cpu.user{env:prod} by {host}`) | Tags from `by {…}` |
| `log` | Log | Log searches with a measure (count, or an aggregate of a numeric attribute) | `groupBy` attributes |
| `apm` | APM | Span searches with a measure; `entryOnly` counts one span per request | `groupBy` attributes |
| `event` | Event | Counts matching change events, e.g. `kind:deployment alert_type:error` | `groupBy` fields and tags |
| `error_tracking` | Error tracking | Error issues matching a span search | One group per issue |
| `composite` | Composite | A boolean expression over other monitors' statuses | None |

`metric`, `log`, `apm` and `event` share `QueryMonitorConfig`. Each query's `source` must match the type (`metrics`, `logs`, `spans`, `events`). All six telemetry types run on the server, not on private runners, and use the virtual location `query`.

In **Events**, filter by service, environment or kind and choose **Create monitor**. For one notification per failed release window, count `kind:deployment alert_type:error`, choose **sum** over five minutes and set the alert threshold above zero. Select a service to open an alert and page its policy. Direct notification channels receive state changes separately. An acknowledgment stops escalation; after the final matching event leaves the window the count returns to zero and the alert can recover.

## Query monitor configuration

| Field | Meaning |
| --- | --- |
| `queries` | 1–5 `NamedQuery` objects (`{name, source, query, groupBy?, measure?, entryOnly?, hidden?}`) |
| `formula` | Optional arithmetic over query names, e.g. `a / b * 100` or `per_minute(a)`, with the [functions of dashboard formulas](dashboards.md#scalar-widgets-reduce-then-apply-formulas). Without a formula exactly one query may be visible (`hidden` not set) |
| `window` | Seconds of data each evaluation looks at, 60 s to 2 days |
| `aggregation` | How the window is reduced per group: `avg`, `sum`, `min`, `max`, `last`, `count`, or `overall`, which measures logs, spans and events over the whole window at once. The default follows the measure: `sum` for counts, `overall` for percentiles, averages, unique values and error rates, and `avg` for metrics |
| `comparator` | `>`, `>=`, `<`, `<=` |
| `thresholds` | `{critical, warning?, criticalRecovery?, warningRecovery?}` |
| `detection` | `threshold` (default), `change`, `anomaly`, `forecast` or `outlier`; see below |
| `evaluationDelaySeconds` | 0–3600; shifts the window back for sources that arrive late |
| `requireFullWindow` | Groups whose first point comes after the window start count as having no data. Ignored with `overall` |
| `noData` | `{action: 'ignore' \| 'alert' \| 'warn' \| 'resolve' \| 'last', afterSeconds}` |
| `multiAlert` | One alert per group instead of one per monitor; needs a group-by |
| `notifyOnWarn` | Warning groups also open alerts, with severity `warning` |
| `message` | The notification template; empty uses the default for the type |

Validation runs on create, update, import and preview, and failures are 400s that name the field:

- Metric expressions are parsed with `tryParseMetricExpression`, and the error includes the position.
- Formulas are parsed with `parseFormula` and may only reference existing query names.
- Thresholds are checked against the comparator: with `>` a warning must be below the critical threshold, and a recovery value must be on the healthy side of its threshold.
- `multiAlert` and the `outlier` mode need a group-by.

Query monitors default to a 60-second interval, and their `failureThreshold` and `recoveryThreshold` are 1, because the window already smooths the data. The form hides those fields, timeouts, locations and retries.

## How an evaluation works

An evaluation at time `now` looks at the window `[now − delay − window, now − delay)`.

1. The visible queries, or the queries the formula references, run through the query seam (`runTelemetryQuery`) with a step that gives roughly 10–300 buckets per window. Anomaly, change and forecast modes fetch more history; see below.
2. Count-like log and span queries are zero-filled before the formula: an empty bucket is a 0, not missing data. A group that one query reports but another doesn't gets a zero series, so `errors / requests` reads 0% instead of no data.
3. The formula is applied with `evaluateFormula`. Its output, or the single visible query's, has one series per group.
4. Each series is reduced over the window with `aggregation`. With `requireFullWindow`, a series that starts late counts as no data.

   With a formula and the `sum` aggregation, threshold and change monitors swap steps 3 and 4: each query is summed over the window first, and the formula is applied to the sums. This matches Datadog's `.as_count()` evaluation. Use it for ratios of counts. With `a / b * 100` over errors and requests, the result is the window's error rate. Averaging per-bucket rates would instead count a quiet minute whose only request failed as 100%.

   With the `overall` aggregation, threshold and change monitors don't use buckets: every query returns one value for the window, and the formula is applied to those. A p95 is the p95 of all requests in the window, and unique users are counted once, however often they return. `sum` can't add such values up, so a monitor saved with it uses `overall`.
5. The detection mode turns the reduced value, or the raw points, into the value that is compared with the thresholds.
6. Each group's state is updated, the result is persisted, and alerts and notifications follow.

### Detection modes

| Mode | Parameters | Evaluated value |
| --- | --- | --- |
| `threshold` | | The reduced window value |
| `change` | `compareToSeconds`, `changeType: absolute \| percent` | The window value minus the value of the same window `compareToSeconds` earlier (the queries run a second time, shifted). `percent` divides by the earlier value |
| `anomaly` | `algorithm`, `deviations` (1–6), `seasonality`, `direction` | The percentage of window points outside the expected band. Thresholds are percentages |
| `forecast` | `lookbackSeconds`, `horizonSeconds` | A least-squares linear trend over the lookback, evaluated at `now + horizon` |
| `outlier` | `tolerance` (MAD multiplier), `percent` | At each timestamp with at least 3 reporting groups, a group's point is an outlier when it is more than `tolerance` scaled median absolute deviations from the median of all groups and at least `percent`% of the median away from it. The value is the percentage of the group's window points that were outliers. Thresholds are percentages |

Anomaly algorithms build the expected band from history:

- `basic`: the mean and standard deviation of the last hour (at least 30 buckets). It adapts quickly and ignores seasonality.
- `agile`: the median of the same time in the previous 3 seasons (hourly, daily or weekly), shifted by the recent median deviation from it, so a level shift is absorbed within about 30 minutes. The width comes from the median absolute deviation of the history.
- `robust`: the median and median absolute deviation of the same time (±2 buckets) in the previous 4 seasons, once at least 3 of them have data. Recent level shifts and a single unusual season don't move it.

`deviations` scales the band's width. Until there is enough history the value is unknown and the group keeps its state. `agile` and `robust` query 3 or 4 seasons of history, so a weekly seasonality reads up to four weeks of data per evaluation.

Anomaly buckets are at least a minute wide. Exporters and scrapers commonly report every 60 seconds (the OpenTelemetry SDK default), so finer buckets would be full or empty depending on when a report landed, and counts would look anomalous by phase alone. History older than raw retention is compared in 5-minute rollup buckets.

`direction` limits the band to values above it, below it, or both. The preview and the detail chart draw the band, and the forecast line, for up to 10 groups.

### Group states and hysteresis

Each group (one per tag combination, or `*` for an ungrouped query) has a state: `ok`, `warn`, `alert` or `no_data`.

- A group enters `alert` when its value breaches `critical`, and `warn` when it breaches `warning`.
- It leaves a state only once the value gets past that state's recovery value, which defaults to the threshold. With `> 90` and `criticalRecovery: 80`, a host at 85% stays alerting.
- When a group has no data for at least `noData.afterSeconds`, the action decides its state:
  - `alert` or `warn`: that state, with the reason "No data".
  - `resolve`: `ok`.
  - `ignore` or `last`: the group keeps its state, with the reason "No data (state kept)".
- A group that stops reporting is removed after `max(afterSeconds, 2 × window)`, and its alert is resolved. A group that the no-data policy holds in a non-OK state is kept for at least 24 hours. An ungrouped monitor keeps its single group however long it has no data.
- Up to 1,000 groups are tracked per monitor. Further groups are ignored and the evaluation records a warning.

The monitor status follows the worst group: `down` if any group alerts, `degraded` if any warns, otherwise `up`. A monitor is `pending` until its first evaluation, and while no group has any data. The UI shows these as Alert, Warn, OK and No data.

Group states are stored in `monitor_group_state`, one row per (monitor, group key). Each row holds the group's tags, label, status, reason, value, when the status last changed, the last evaluation and data times, and alert bookkeeping. Changing a monitor's queries resets its group states.

## Alerting

Each evaluation is ingested like an uptime check result, so uptime %, daily stats, monitor events, live updates, maintenance windows, dependencies, reminders, channel notifications, status pages and monitor-based SLOs all work unchanged.

- **Simple alert** (`multiAlert` off): one alert per monitor with dedup key `monitor:<id>`, opened when the monitor goes `down` and resolved when it recovers. The summary reads "High CPU: 97.2% > 90%".
- **Multi alert**: one alert per alerting group with dedup key `monitor:<id>:<groupKey>` (hashed when long), for example "High CPU on host:web-3: 97.2% > 90%". A group alert is opened once per episode, and resolved when the group recovers (if the monitor auto-resolves) or is removed. There is no extra monitor-level alert. Pausing or deleting the monitor resolves all of its group alerts. Error tracking monitors always alert per issue.
- **Warnings** map to `degraded`: a channel notification, no page. With `notifyOnWarn`, warning groups also open alerts with severity `warning`. In simple mode a warning alert that turns critical is resolved and reopened as critical.
- Alert details contain the rendered message, the value, the thresholds, the group, the window, a link to the monitor and an explore link to the metrics, logs or traces for the window.
- Maintenance windows suppress alerts as they do for uptime monitors, and paused monitors are not evaluated.

Channel notifications stay per monitor in both modes: one message when the monitor status changes, not one per group.

### Notification templates

`message` is a template with `{{variable}}` substitutions and sections that only render for one kind of notification:

```text
{{#is_alert}}{{monitor.name}} on {{group}}: {{value}} {{comparator}} {{threshold}} over the last {{window}}.{{/is_alert}}
{{#is_warning}}{{monitor.name}} on {{group}} is near its threshold: {{value}}.{{/is_warning}}
{{#is_recovery}}{{monitor.name}} recovered on {{group}}: {{value}}.{{/is_recovery}}
{{#is_no_data}}{{monitor.name}} has had no data for {{group}}.{{/is_no_data}}
```

| Variable | Value |
| --- | --- |
| `value`, `threshold`, `warn_threshold`, `comparator` | The evaluated value and thresholds, formatted with the query's unit |
| `monitor.name`, `monitor.url` | The monitor's name and a link to it |
| `group`, `group.<tag>` | The group label (`host:web-3`) or one of its tags (`{{group.host}}`) |
| `window`, `last_triggered_at` | The window (`5m`) and when the group last triggered |

`{{^is_alert}}…{{/is_alert}}` renders when the section does not apply. `{{#is_match "group.env" "prod" "live"}}…{{/is_match}}` renders when a variable contains one of the texts, and `{{#is_exact_match "group.env" "prod"}}…{{/is_exact_match}}` when it equals one of them; neither minds upper and lower case, and `""` stands for "has no value". Unknown variables and unbalanced sections are reported as warnings by `templateWarnings`; the form shows them as you type, with a sample rendered for each state from the preview's values; placeholders such as `<host>`, `<value>` or `<threshold>` stand in for what isn't known yet (no group in that state, or no threshold set).

## Error tracking monitors

```ts
{ query: 'service:checkout env:prod', trigger: 'new_issue' | 'regression' | 'high_impact', threshold?: number, window: number, message: string }
```

Issues come from the unified error inbox (`telemetry/errors/monitor.ts`, see [Error tracking](../error-tracking.md)), so errors from APM, RUM, logs, mobile and Sentry SDKs all count: the issues with occurrences in the window, at most 500 (most occurrences first), filtered by the query. The query uses the span search syntax over these issue fields:

| Field | Matches |
| --- | --- |
| `service`, `env` | The issue's service; occurrences in that environment (pushed into SQL when they are top-level terms) |
| `error.type`, `error.message`, `error.fingerprint` (also with `@`), `error_fingerprint` | The exception type, message and fingerprint |
| `resource` (or `resource_name`), `culprit` | The endpoint and the top in-app stack frame |
| `source` | Where the issue's errors came from: `apm`, `rum`, `logs`, `mobile` or `sdk` (an issue can have several) |
| `release` (or `version`), `level`, `platform` | The release the issue was last seen in, the level (`fatal`, `error`, `warning`, `info`) and the platform |
| `priority`, `assignee` | The triage priority (`high`, `medium`, `low`) and the assignee (`user:<id>` or `team:<name>`) |
| `issue` (or `issue.id`), `issue.status` | The issue (its id, `ERR-12` or `12`) and its status: `open`, `resolved` or `ignored`, or the inbox wording `unresolved` or `archived` |
| `status` | Always `error`, so `status:error` from a span search keeps matching |
| Free text | The title, type, message, culprit and resource |

Other fields, such as `host`, never match, and the evaluation reports a warning naming them. `count` is the number of occurrences in `[from, to)` (in the filtered environment). A different source can be plugged in for tests or integrations:

```ts
setErrorIssueProvider(async (ctx, { query, from, to }) => ({
  issues: [{ id, title, service, env, firstSeen, lastSeen, count, regressedAt, status: 'open' | 'resolved' | 'ignored' }],
  warnings: [],
}));
```

Times are epoch milliseconds. `setErrorIssueProvider(null)` restores the unified inbox provider. The APM-only provider (`telemetry/traces/monitor-issues.ts`) remains available to plug back in.

Each matching issue is a group (`issue:<id>`) that alerts on its own:

- `new_issue`: the issue was first seen within the window.
- `regression`: the issue regressed within the window.
- `high_impact`: the issue occurred at least `threshold` times within the window.

## Composite monitors

```ts
{ monitors: [{ ref: 'a', monitorId }, { ref: 'b', monitorId }], expression: 'a && (b || !c)', includeWarn: false, message }
```

- A referenced monitor is true while it is `down`, or `degraded` when `includeWarn` is set. Paused, maintenance, pending and unknown monitors count as false.
- The expression supports `&&`, `||`, `!` (or `and`, `or`, `not`) and parentheses. Validation rejects unknown refs, syntax errors (with the position), a composite that references itself and cycles through other composites. Composites of composites are allowed.
- Composites are evaluated on their schedule and right after a referenced monitor changes status. These extra evaluations are capped at 10 per minute per composite.
- Deleting a monitor that a composite references fails with 409 and names the composite.

## Results

Every evaluation writes a `check_results` row with `locationId: 'query'`. Its latency is the evaluation's duration, and its message is a summary such as "2 of 12 hosts alerting; max 97.2% > 90%". `details.query` holds a `QueryEvaluationDetails`:

```ts
{
  level: 'ok' | 'warn' | 'alert' | 'no_data',
  value: number | null,            // the worst group's value
  unit?: string | null,
  comparator?, thresholds?, detection?,
  window?: { from, to },           // epoch ms
  counts: { ok, warn, alert, no_data },
  total: number,
  groups: EvaluatedGroup[],        // worst first, at most 50: {key, group, label, status, value, reason}
  warnings: string[],
  expression?: string,             // composites
  monitors?: { ref, monitorId, name, status, value: boolean }[],
}
```

A failed evaluation, such as a query the store rejects, is recorded with the message "Evaluation failed: …" and the error as a warning. The monitor and its groups keep their last states.

## API

All endpoints are under `/api/v1`.

| Endpoint | Role | Description |
| --- | --- | --- |
| `POST /monitors`, `PATCH /monitors/:id` | responder | Create and update; the telemetry types take the configs above |
| `GET /monitors` | viewer | Each telemetry monitor also has `lastEvaluation: {value, unit, level} \| null`, from its latest evaluation in the last 24 hours |
| `POST /monitors/preview` | viewer | Evaluates a possibly unsaved definition without persisting anything |
| `POST /monitors/test` | responder | For telemetry types, the same as a preview at the current time |
| `GET /monitors/:id/groups` | viewer | Current group states, worst first |
| `POST /monitors/:id/run` | responder | Evaluates now ("Evaluate now" in the UI) |
| `DELETE /monitors/:id` | responder | 409 when a composite references the monitor |

`POST /monitors/preview` takes `{type, config, from?, to?, monitorId?}`. `from` and `to` are epoch milliseconds or ISO strings; the range defaults to the last hour and is capped at 90 days. A range that ends more than a minute ago is evaluated as of its end. `monitorId` evaluates from the saved monitor's current group states (for a range ending now) and excludes the monitor from composite cycle checks. The response is a `MonitorPreview`:

```ts
{
  series: SeriesResult[],          // the evaluated output over the range, at most 50 groups
  band?: MonitorBand[],            // anomaly band or forecast line per group: {group, label, kind, upper, lower, expected}
  evaluation: { at, window, status, level, groups, counts, total, message },
  thresholds: { critical, warning?, criticalRecovery?, warningRecovery?, comparator },
  unit?: string | null,
  from, to, step,
  warnings: string[],
  monitors?: [...],                // composites: each sub-monitor's current state
}
```

For threshold and change detection, `series` holds the value an evaluation would compare at each moment: the window's aggregation, and for change monitors its change from the earlier window. Each chart step keeps its worst value, so the chart crosses a threshold wherever the monitor would have alerted.

`GET /monitors/:id/groups` returns `MonitorGroupRow[]`: an `EvaluatedGroup` plus `since`, `lastEvaluatedAt`, `lastDataAt`, `alertId` (the open alert covering the group) and `exploreUrl`.

## User interface

- **List** (`/monitors`): the type filter groups "Synthetics & uptime" and "Telemetry" and can show all monitors of either kind. Telemetry rows show their latest value ("97.2%", "3 errors", "True") and data source instead of latency and locations.
- **Form** (`/monitors/new?type=metric`): the type picker has the same two groups. Query types use five steps:
  1. Define the metric, log, event or span query.
  2. Preview: the live chart with thresholds, bands and per-group states, refreshed as you type.
  3. Set alert conditions: detection mode, window, aggregation and thresholds.
  4. Alert grouping and missing data.
  5. Notify your team: name, message template and service.

  Error tracking and composite monitors have their own shorter steps. A summary card describes the monitor in words.
- **Detail** (`/monitors/:id`): the condition in words, value and alerting stats, the evaluation chart with status markers, per-group states with alert and explore links, the composite breakdown, and an evaluation history. Clicking a history row opens the full result in a drawer.
- **Metrics explorer**: "Create monitor" opens the form with the explorer's valid queries and first visible formula.

### Prefill links

Other pages can open the form with queries filled in:

```text
/monitors/new?type=metric&def=<encodeURIComponent(JSON.stringify({queries, formula?}))>
/monitors/new?type=metric&q=<metric expression>
```

`queries` are `NamedQuery` objects. Queries from a source the type can't evaluate are skipped with a notice, at most five are kept, and without a formula only the first visible query stays visible. In the web app, `newMonitorLink(type, queries, formula?)` in `pages/monitors/query/model.ts` builds the first form.

## Development

`apps/server/scripts/dev-monitors.ts` starts an in-memory Opsvorn on port 3995 with synthetic telemetry (24 hours of metrics in the metrics store; 7 days of logs, spans and error issues from a query override and a fake issue provider), an on-call setup, and monitors that cover every type and detection mode:

```sh
pnpm build
PORT=3995 pnpm --filter @opsvorn/server exec tsx scripts/dev-monitors.ts
```

Sign in as `dev@example.com` / `opsvorn-dev-pass`. The script writes new metric points every 10 seconds. Recurring incidents are timed from the start, so for the first 25 minutes or so most monitors are alerting: a CPU spike on web-3 (45 minutes every 90), a checkout error and latency incident (75 minutes every 3 hours), a payments error-log spike (45 minutes every 2 hours) and a drop in search traffic (50 minutes every 6 hours), plus a filling disk on db-1, a load outlier on web-2 and a new checkout error. They recover and recur while you watch.
