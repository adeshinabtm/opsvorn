# Moving from another tool

You can run Opsvorn next to the tool you have, compare them for a while and switch when you trust
the result. **Migrate to Opsvorn** in the app walks through the same steps:

1. **Send the same data to both.** Your agents, SDKs and exporters can usually stay: Opsvorn accepts
   the formats of OpenTelemetry, Prometheus, Datadog, Splunk, Loki, Elastic, StatsD, InfluxDB,
   Graphite, Fluent Bit and syslog. See [Telemetry intake](telemetry/ingest.md).
2. **Bring your on-call setup** from PagerDuty, Opsgenie or Datadog On-Call. See
   [Import an on-call setup](on-call.md#import-an-on-call-setup).
3. **Convert dashboards, alert rules and monitors**, which is what this page is about.
4. **Point your alerts at Opsvorn.** Alertmanager, Grafana, cloud alarms and everything that sends
   PagerDuty events can page through it. See [Integrations](integrations.md).

## Convert dashboards and alerts

An import turns the files you exported into Opsvorn [documents](config-as-code.md) in YAML. Nothing
is created until you apply them, and Opsvorn never changes anything in the other tool.

**In the app**, open **Config as code → Import**, choose the tool and its files, and press
**Convert**. You see the documents, what to check, and what could not be converted. **Preview plan**
shows what would be created, and **Apply** creates it.

**On the command line**, [`opsvornctl`](../tools/opsvornctl/README.md) converts files and directories,
or reads everything from the tool itself with a read-only key. The key is sent only to that tool:

```sh
opsvornctl import grafana dashboards/ --out opsvorn/grafana.yaml
GRAFANA_TOKEN=… opsvornctl import grafana --from https://grafana.example.com --out opsvorn/grafana.yaml

opsvornctl plan opsvorn
opsvornctl apply opsvorn
```

Three things to know about the result:

- **Whatever needs a look is written down.** A document that was converted with a difference has an
  `opsvorn.com/todo` annotation that says what to check. A panel that can't be converted becomes a
  yellow note in the same place with its original query, so no dashboard silently loses a chart.
  Everything that was left out is listed with the reason.
- **Alerts need a notification channel.** Map the names of the other tool to your
  [notification channels](notification-channels.md) in the options, or with
  `--channel-map NAME=CHANNEL`. The name can be a contact point, a receiver or `@handle`, a label
  such as `team:payments`, or `default` for every other alert. Without one, the monitor still opens
  an alert, but notifies nobody.
- **Import again as often as you like.** The same input gives the same document names, so a second
  import updates what the first one created.

## Grafana

Export a dashboard as JSON (**Export**, or **Share → Export**), in the classic or the v2 format.
Export alert rules under **Alerting → Alert rules**, as JSON or YAML. With `--from`, a service
account token with the **Viewer** role is enough.

| Grafana | Opsvorn |
|---|---|
| Time series, graph, trend, heatmap, histogram, state timeline | Line, area or bar chart |
| Stat, gauge | Single value, with thresholds as colors |
| Bar gauge, pie chart, bar chart | Top list |
| Table | Table |
| Logs | Log list |
| Text, alert list | Note, alert list |
| Rows and tabs | Groups |
| Query, custom, interval and constant variables | Variables, also inside queries |
| Alert rules: provisioning files, exports, the ruler API and alerts of old dashboards | Metric and log monitors with the same threshold, pending period and "no data" behaviour |
| Math, reduce and threshold expressions | Formulas |

Panels and rules on **Prometheus** and **Loki** (and what speaks their languages, such as Mimir,
Thanos and VictoriaMetrics) are translated. Queries of other data sources, for example SQL or
CloudWatch, become notes with the original query. So do plugins that Opsvorn has no widget for.

## Prometheus, Mimir and Loki

Pass rule files, a `PrometheusRule` from Kubernetes, or the answer of `GET /api/v1/rules`.
`opsvornctl import prometheus --from https://prometheus.example.com` reads the rules of a running
server.

| Prometheus | Opsvorn |
|---|---|
| Alerting rules with a comparison | `metric` monitors, or `log` monitors for LogQL |
| Conditions joined with `and` or `or` | One monitor for each, or a formula where that says the same |
| `absent()` | A monitor that alerts on missing data |
| `predict_linear()` | A forecast monitor |
| `for` | The window that the condition has to hold for |
| `severity` and other labels | Severity and tags |
| `summary` and `description`, with `{{ $value }}` and `{{ $labels.x }}` | The message, with Opsvorn's template variables |
| Recording rules | Written out in the alerts that use them |

An `alertmanager.yml` isn't converted. Its receivers map to notification channels, and routing
follows the services and escalation policies of Opsvorn.

### How PromQL is translated

Metrics keep their names, and `:` becomes `_`. `rate()`, `irate()`, `increase()`, `delta()`,
`deriv()`, `predict_linear()`, `avg_over_time()`, `min_over_time()`, `max_over_time()`,
`sum_over_time()`, `last_over_time()`, `histogram_quantile()`, `topk()`, `bottomk()`, label matchers,
`by`, arithmetic and `offset` have counterparts in the [metric query language](telemetry/metrics.md).

Two things are converted with a to-do, because only you know your labels: `without` becomes a grouping
by the labels the query mentions, and the condition after `and`, `or` or `unless` is left out.

Tell the importer how your metrics arrive, because histograms are stored differently: **remote
write** keeps the `_bucket`, `_sum` and `_count` series, while a **scrape** by Opsvorn or its agent
stores one distribution that has percentiles of its own (`--metrics-from scrape`).

What has no equivalent is reported instead of guessed: comparisons with `bool`, `quantile()` and
`stddev()` over series, `quantile_over_time()`, `changes()`, `resets()`, the `%` and `^` operators, and
the `@` modifier. `absent()` becomes a monitor that alerts when data is missing.

## Datadog

`opsvornctl import datadog --api` reads your monitors, dashboards, powerpacks and synthetic tests:

```sh
export DD_API_KEY=… DD_APP_KEY=…
opsvornctl import datadog --api --dd-site datadoghq.eu --out opsvorn/datadog.yaml
```

The application key needs the scopes `monitors_read`, `dashboards_read` and `synthetics_read`. A part
the key may not read is left out with a warning. `--only dashboards` reads one part, and `--dd-tags
team:web` the monitors with a tag.

You can also pass JSON files: an exported dashboard or monitor, or answers of Datadog's API. Import a
dashboard together with the monitors it shows and the powerpacks it uses, so that they stay linked.

| Datadog | Opsvorn |
|---|---|
| Dashboards | Dashboards with the same layout, groups, units, thresholds, colors and template variables |
| Time series, values, top lists, tables, changes and scatter plots | The same as charts, values, top lists and tables |
| Bar, pie and tree charts, maps and host maps | Top lists |
| Heat maps and distributions | Line charts |
| Lists of logs and events, monitor summaries, alert graphs and check status | Log list, monitor summary, chart or value |
| Queries on metrics, logs, spans and events, with formulas | The same data in Opsvorn |
| Powerpacks | Powerpacks, shown with the values that each dashboard gave them |
| Metric, log, trace, event, error tracking and service check monitors | Monitors with the same window, thresholds, recovery and "no data" behavior |
| Change, anomaly, forecast and outlier detection | The same kind of detection |
| Composite monitors | Composite monitors of the converted ones |
| Messages with `{{#is_alert}}`, `{{#is_match}}` and `{{host.name}}` | The same [message templates](telemetry/monitors.md) |
| `@slack-…`, `@pagerduty-…` and other handles | Notification channels through the channel map, otherwise a to-do |
| HTTP and multistep API tests, with variables, checks and sign-in | HTTP monitors and API tests |
| SSL, TCP, ICMP and DNS tests | TLS, TCP, ping and DNS monitors |
| Browser tests | A browser test that opens the page. Record the steps again: the to-do lists them. |

The converted monitors and tests run on the data that reaches Opsvorn. The Datadog Agent can send to
both tools at once, and the metrics keep their names. See
[Datadog agents and libraries](ingest/datadog-apm.md).

Not converted: monitors and widgets on data that Opsvorn doesn't query this way, such as real-user
monitoring, processes, CI, cloud cost, security signals, SLO lists and service maps, and gRPC and
mobile tests. The values of secret global variables aren't part of an export, so create those again.
Passwords and tokens in tests become references to the secret `datadog-import`. With **Store the
credentials** (`--store-secrets`), an admin saves their values during the import.

## Dynatrace

`opsvornctl import dynatrace --from` reads your metric events, anomaly detectors, dashboards and
synthetic monitors:

```sh
export DYNATRACE_TOKEN=…            # an access token, for everything but new dashboards
export DYNATRACE_PLATFORM_TOKEN=…   # a platform token, for the dashboards of the Dashboards app
opsvornctl import dynatrace --from https://abc12345.live.dynatrace.com --out opsvorn/dynatrace.yaml
```

The access token needs the scopes `settings.read`, `ReadConfig` and `ReadSyntheticData`, and the
platform token `document:documents:read`. A part a token may not read is left out with a warning, and
`--only dashboards` reads one part. Dashboards that came with Dynatrace are left out. For Dynatrace
Managed, use the address with your environment: `https://dynatrace.example.com/e/ENVIRONMENT`.

You can also pass JSON files: dashboards you downloaded in the Dashboards app, or answers of the
settings, configuration and synthetic APIs.

| Dynatrace | Opsvorn |
|---|---|
| Metric events and anomaly detectors, on metric selectors or DQL | Metric, log and trace monitors with their event text as the message |
| Static thresholds | The same thresholds |
| Auto-adaptive thresholds and seasonal baselines | Anomaly detection with a similar tolerance |
| An alert on missing data | A "no data" alert |
| Event type and metadata | Severity and tags |
| Classic dashboards and those of the Dashboards app | Dashboards with the same layout, titles, units, thresholds, colors and variables |
| `timeseries`, and `fetch` of logs, spans and events with `summarize` or `makeTimeseries` | Metric, log, span and event queries with formulas |
| `builtin:` and `dt.` metrics of hosts, containers, Kubernetes, services and clouds | The metrics that the Opsvorn agent, OpenTelemetry and the cloud integrations send |
| HTTP monitors, with their checks, headers and values read by simple scripts | HTTP monitors and API tests |
| Browser clickpaths | Browser tests with the same steps |

**Alerts look at a period instead of single minutes.** Dynatrace opens a problem when, for example, 3 of
5 one-minute samples are over the threshold. The monitor looks at 3 minutes: a count is added up, so
"more than 5 a minute" becomes "more than 15 in 3 minutes", and any other number has to be over the
threshold for all of them. Preview each monitor before you rely on it.

**Send the data as well.** OneAgent only talks to Dynatrace, so install the
[Opsvorn agent](telemetry/ingest.md#opsvorn-agent) or OpenTelemetry next to it. Metrics of your own keep their names.

Not converted: notebooks, code tiles, queries that list problems, entities or their relations, and tiles
for SLOs, maps and the health of hosts. Fields that Dynatrace cuts out of a log line with `parse` need a
[log pipeline](telemetry/logs.md) here; the to-dos name them. Alerts on values *outside* a range keep
only the upper end. Passwords and tokens in monitors become references to the secret `dynatrace-import`;
`--store-secrets` saves their values.

## New Relic

`opsvornctl import newrelic --api` reads your alert conditions, dashboards and synthetic monitors:

```sh
export NEW_RELIC_API_KEY=…   # a user key, it starts with NRAK-
opsvornctl import newrelic --api --out opsvorn/newrelic.yaml
```

It reads every account that the key can see. `--account 1234567` picks one, `--region eu` is for accounts in
Europe, and `--only dashboards` reads one part. A part the key may not read is left out with a warning.

You can also pass files: the JSON of a dashboard from **Copy JSON to clipboard**, answers of NerdGraph, or
the YAML files of quickstarts.

| New Relic | Opsvorn |
|---|---|
| NRQL conditions with static thresholds | Metric, log and trace monitors with the same thresholds |
| NRQL conditions with baselines | Anomaly detection with a similar tolerance |
| Conditions on hosts, processes and storage | Metric monitors |
| "Signal lost" | A "no data" alert |
| Policies | The tag `policy:<name>`, which `--channel-map "policy:Payments=ops-slack"` sends to a channel |
| Dashboards, one for each page | Dashboards with the same layout, titles, units, thresholds and variables |
| `Metric`, `Log`, `Transaction`, `TransactionError`, `Span`, `SystemSample`, `K8s…Sample`, `PageView` and others | Metric, log, span and event queries with formulas |
| `FACET`, `TIMESERIES`, `WHERE`, `LIKE`, `filter()`, `percentage()`, `rate()` | Groups, charts, filters and formulas |
| Ping, simple browser and broken links monitors | HTTP monitors |
| Scripted API tests with `$http` or `got` | API tests with the same requests, checks and values |
| Scripted browser tests with Selenium, and step monitors | Browser tests with the same steps |
| Certificate checks | Certificate monitors |

**A condition looks at its whole period.** "Above 5 for at least 10 minutes" becomes a monitor of 10 minutes
whose lowest value has to be above 5, and "at least once in 10 minutes" takes the highest value.

**Send the data as well.** Applications that already use OpenTelemetry need only the new address. The New Relic
agents only talk to New Relic: replace them with OpenTelemetry or the
[Opsvorn agent](telemetry/ingest.md#opsvorn-agent). Metrics and attributes of your own keep their names.
Incidents of New Relic can page you through [its webhook](ingest/devtools.md#paging-from-datadog-sentry-and-new-relic) while you compare.

Not converted: mobile apps, New Relic's own usage and billing, subqueries, functions such as `funnel()` and
`histogram()`, metrics of on-host integrations such as `MysqlSample`, and comparisons with an earlier week.
A widget that can't be converted becomes a note with its query and the reason. Scripts are read, not run: one that
builds its requests in a way Opsvorn can't follow is skipped. Values of secure credentials aren't part
of any export, so the to-dos name the variables to create.

## Splunk

`opsvornctl import splunk --from` reads your alerts, dashboards, macros and event types from the
management port, usually 8089:

```sh
export SPLUNK_TOKEN=…     # Settings → Tokens
opsvornctl import splunk --from https://splunk.example.com:8089 --out opsvorn/splunk.yaml
```

Splunk's own apps are left out. `--app shop,payments` reads only the alerts and dashboards of those
apps. In Splunk Cloud, first allow your address to use the API: **Settings → Server settings → IP allow
list → Search head API access**.

You can also pass the directory of an app, or its files: `savedsearches.conf`, `macros.conf`,
`eventtypes.conf`, dashboards in Simple XML and the source of Dashboard Studio dashboards. Settings in
`local` win over those in `default`, as in Splunk. Add the files with the macros and event types,
because a search that uses an unknown one can't be translated.

| Splunk | Opsvorn |
|---|---|
| Alerts on a number of results, hosts or sources, or on a custom condition | Log monitors with the same window, threshold and severity, one alert per group where the search groups |
| Throttling | Repeated notifications after the same time |
| E-mail, Slack and webhook actions | Notification channels through the channel map, otherwise a to-do |
| `$name$`, `$job.resultCount$` and grouped `$result.field$` in messages | The same [message templates](telemetry/monitors.md) |
| Dashboards in Simple XML and Dashboard Studio | Dashboards with the same layout, titles, units, colors and tabs |
| Time inputs, dropdowns and text inputs | The dashboard's time range and variables |
| Searches with `stats`, `timechart`, `chart`, `top`, `rare`, `tstats` and `mstats` | Log and metric queries with formulas |
| `where`, `eval`, `rename`, `regex`, macros and event types | Written into the query that uses them |

**Send the logs the same way.** A search such as `index=shop sourcetype=checkout` becomes
`index:shop source:checkout`. Logs have these fields when they arrive through the
[Splunk HTTP Event Collector address](ingest/splunk-hec.md), so point your forwarders there. For logs
from elsewhere, change the searches: the to-dos name the fields they need. Fields that Splunk extracts
while it searches must be in the event or added by a [log pipeline](telemetry/logs.md).

Not converted: searches that join, look up or search again (`join`, `append`, `transaction`,
`lookup`, a search in square brackets), data models, searches of Splunk's own logs, and scheduled
reports without an alert condition.

## Uptime Kuma

Pass the JSON backup from **Settings → Backup → Export**. Credentials found in the backup become
references to an Opsvorn secret. With **Store the credentials** (`--store-secrets`), an admin saves
their values during the import.

| Uptime Kuma | Opsvorn |
|---|---|
| HTTP, keyword and JSON query monitors | `http` monitors with keyword and JSON-path assertions |
| Certificate expiry notification on an HTTPS monitor | An extra TLS certificate monitor |
| Port, ping (also Tailscale) and DNS | `tcp`, `ping`, `dns` |
| Push | `heartbeat` |
| Real browser | `browser` |
| Postgres, MySQL, MongoDB, Redis, SQL Server, MQTT and gRPC | `tcp` checks of the host and port, with a to-do |
| Groups and tags | Tags (`group:<name>` for groups) |
| Notifications (Slack, Discord, Teams, Mattermost, Google Chat, webhook, Telegram, SMTP, PagerDuty, Opsgenie, ntfy, Gotify, Pushover and Twilio) | Notification channels |
| Maintenance (manual, single, cron, weekday and day-of-month) | Maintenance windows, in their own time zone |
