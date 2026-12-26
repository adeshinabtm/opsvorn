# Change events

Change events record what changed and when: deployments, configuration changes, feature flags,
infrastructure work, alerts from other tools and free-form annotations. Opsvorn draws them as markers
on charts, lists them on the **Events** page (`/events`), shows them next to
[alerts and incidents](#what-changed-on-alerts-and-incidents) and uses them in root cause analysis: an
insight shows the changes that happened shortly before it started (see [insights](insights.md)).

Events arrive four ways:

| Source | How | `source` column |
| --- | --- | --- |
| Datadog Events API v1 | `POST /api/v1/events` with an ingest key (CI pipelines, Datadog clients and integrations) | `api`, or the lowercased `source_type_name` |
| Opsvorn users | **Post event** on the Events page, or the same endpoint with an API token or session (responder+) | `manual` (UI) / `api` |
| APM | A new `version` seen in a service's traces is recorded as a deployment automatically | `apm` |
| DogStatsD | `_e{…}` datagrams sent to the StatsD listener | `dogstatsd`, or the lowercased `s:` source type |

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/insights/events.ts` | Storage, kind detection, listing and query language, APM deployment scan, retention |
| `apps/server/src/api/events.ts` | `/api/v1/events` (Datadog intake + Opsvorn API) |
| `apps/server/src/telemetry/intake/statsd.ts` | DogStatsD `_e{…}` parsing |
| `apps/server/src/shared/insights.ts` | Types (`ChangeEvent`, `ChangeEventInput`, `ChangeEventList`, `DatadogEvent`) |
| `apps/web/src/pages/events/` | `/events` page, `useChangeEvents` / `eventMarkers` overlay hooks, safe Markdown renderer |
| `apps/server/test/events-*.test.ts` | Tests |

## Data model: `change_events`

| Column | Notes |
| --- | --- |
| `id` | UUID |
| `ts` | When the change happened (`date_happened`) |
| `kind` | `deployment`, `config`, `feature_flag`, `infrastructure`, `alert` or `custom` |
| `title`, `text` | Text is Markdown (Datadog's `%%% … %%%` wrapper is accepted) |
| `service`, `env`, `version` | From the body fields or the `service:`, `env:`, `version:` tags |
| `tags` | jsonb map (`team:payments` → `{ "team": "payments" }`, valueless tags map to `""`) |
| `source`, `author`, `url`, `host` | Who or what sent it; `author` is the user or API token name |
| `aggregation_key`, `alert_type`, `priority` | Datadog fields (`info`/`success`/`warning`/`error`, `normal`/`low`) |
| `meta` | `source_type_name`, `related_event_id`, `device_name`, the ingest key name, `intake: dogstatsd` |
| `dedup_key` | Unique idempotency key (used by the APM deployment scan) |

Indexes cover `ts` and `(service, ts)`; `dedup_key` is unique. Titles are stored up to 500
characters and texts up to 20,000. Events older than the events retention (default
90 days, **Data sources › Retention** or **Insights › Rules › Settings**) are deleted by the hourly
`insights-retention` loop.

### Kind detection

An explicit `kind` (body field or `kind:` / `event_type:` / `change_type:` tag) wins. Otherwise:

1. `source_type_name` of an alerting tool (`monitor`, `alert`, `nagios`, `pagerduty`, `opsgenie`…) → `alert`
2. a `version` (field or tag), or deploy words in the title (deployed, release, rollout, rollback, promoted, shipped) → `deployment`
3. feature flag words (flag, toggle, experiment) → `feature_flag`
4. config words (config, setting, environment variable) → `config`
5. infrastructure words (scaled, autoscaling, node, instance, cluster, failover, maintenance, migration, restart, reboot, outage, degraded) → `infrastructure`
6. anything else → `custom`

## Datadog Events API v1

`POST /api/v1/events` accepts Datadog's v1 body, so existing `curl` snippets, CI scripts and Datadog
client libraries work by changing the host and the key:

```bash
curl -X POST "https://opsvorn.example.com/api/v1/events" \
  -H "Content-Type: application/json" \
  -H "DD-API-KEY: $OPSVORN_INGEST_KEY" \
  -d '{
        "title": "Deployed checkout 2.16.0",
        "text": "%%% \nRollout of **coupons v2** \n %%%",
        "tags": ["service:checkout", "env:prod", "version:2.16.0", "team:payments"],
        "alert_type": "info",
        "source_type_name": "github"
      }'
```

```json
{ "status": "ok", "event": { "id": "…", "id_str": "…", "title": "Deployed checkout 2.16.0", "date_happened": 1765465200, "url": "https://opsvorn.example.com/events?event=…", "opsvorn": { "kind": "deployment", "service": "checkout", "…": "…" } } }
```

- **Status** 202 like Datadog. `event.opsvorn` is the stored Opsvorn event.
- **Fields**: `title` (required), `text`, `date_happened` (epoch seconds, default now; at most an hour
  in the future and not older than the events retention), `priority`, `host`, `tags`, `alert_type`
  (unknown values become `info`), `aggregation_key`, `source_type_name`, `related_event_id`,
  `device_name`. Opsvorn extensions: `kind`, `service`, `env`, `version`, `url` (http/https), `source`.
- **Auth**, any of:
  - an ingest key, as `DD-API-KEY`, `X-Opsvorn-Key`, `Authorization: Bearer vgi_…`, the HTTP Basic
    password or `?api-key=`, exactly like the other intake endpoints;
  - a user API token or a signed-in session with the responder role.
- **Encodings**: JSON bodies, optionally `gzip`/`deflate` encoded (as Datadog clients send them).

## Opsvorn API

| Method | Path | Role | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/v1/events?from&to&q&kind&service&env&limit&cursor` | viewer | Newest first. `kind` is a comma-separated list. Returns `{ events, total, counts, histogram, nextCursor }` |
| `GET` | `/api/v1/events?start&end&tags&sources` | viewer | Datadog-compatible listing (epoch seconds) → `{ status: 'ok', events: [DatadogEvent] }` |
| `GET` | `/api/v1/events/:id` | viewer | One event |
| `DELETE` | `/api/v1/events/:id` | admin | Audited |

- `counts` has the number of events per kind for the range and query, **ignoring** the kind filter
  (for the kind chips); `total` and `histogram` respect it.
- `histogram` buckets events per kind with a step that keeps at most ~90 buckets (1 min … 1 day).
- Pagination uses an opaque `(ts, id)` cursor; `limit` defaults to 100 (max 1000).

### Query language (`q`)

Events are searched like logs and traces, with `AND`, `OR`, `NOT` and parentheses. Values match
regardless of case, and an invalid search returns a `400` that says what is wrong.

| Term | Matches |
| --- | --- |
| `checkout timeout` | Title or text contains each word |
| `"connection pool"` | Phrase |
| `service:checkout`, `env:prod`, `version:2.*` | Columns, with `*`/`?` globs: `service`, `env`, `version`, `source`, `author`, `host`, `alert_type`, `priority`, `aggregation_key` |
| `kind:deployment` | Kind (also via the `kind` parameter) |
| `team:payments`, `tags.region:eu-*`, `owner:*` | Any tag (`*` means "has the tag") |
| `source:(github OR argocd)` | One of several values |
| `-source:apm`, `NOT (env:dev OR env:qa)` | Negation of a term or a group |

## Automatic deployment events

The leader-only `insights-deploy-events` loop (every 30 s) reads `apm_versions` rows first seen since
its cursor (a cheap indexed query; the span write path is untouched) and records one `deployment`
event per new `service`/`env`/`version`:

- title `Deployed <service> <version>`, the previous version in the text and a
  `previous_version` tag, `source: apm`, `author: Opsvorn APM`;
- idempotent (`dedup_key apm:deploy:<service>:<env>:<version>`), and skipped when a deployment event
  for that version was already posted (by CI, for instance) in the 6 hours before or the hour after;
- the first version of a brand-new service is not a deployment and is skipped;
- disable it with **Record deployments automatically** in Insights › Rules › Settings.

## What changed: on alerts and incidents

The **What changed** card on the page of an alert or an incident answers the first question of most
investigations. It lists deployments, configuration, feature flag and infrastructure changes from three
hours before the problem began until ten minutes after:

1. changes to the affected services,
2. changes to services they call, directly or through others (up to three calls away, from traces),
3. changes that name no service.

Each entry says how long before the beginning it happened and opens the event. At most eight are listed;
a link leads to all others of the same time and environment.

The affected services come from the alert (`meta.service`, the group of a monitor, the query of the
monitor, or the service definition linked to the on-call service), from the incident (its services and
`service:` tags) or, if neither names one, from known service names in the text. Without any service the
card lists every change. When an alert or incident names one environment (an incident can use an
`env:` tag), changes in others are left out. Changes with no environment are still shown. Events with
`low` priority aren't listed.

`GET /api/v1/alerts/:id/changes` and `GET /api/v1/incidents/:key/changes` return the same (viewer+).
The code is `apps/server/src/telemetry/insights/around.ts`.

## DogStatsD events

The StatsD listener (`OPSVORN_STATSD_PORT`, see [ingest](ingest.md#statsd--dogstatsd)) stores DogStatsD events as
change events at each flush:

```text
_e{<title length>,<text length>}:<title>|<text>[|d:<unix seconds>][|h:<host>][|k:<aggregation key>][|p:normal|low][|s:<source type>][|t:info|success|warning|error][|#tag:value,…]
_e{24,23}:Deployed checkout 2.16.0|Canary first\nthen 100%|t:success|#service:checkout,env:prod,version:2.16.0
```

- Lengths are UTF-8 byte counts of the title and text as sent (an escaped `\n` counts as two), like
  Datadog's clients compute them; character counts are accepted as a fallback.
- `\n` in the text becomes a newline. Fields map like the HTTP API (`s:` → `source_type_name`).
- Events without `d:` take the time the datagram arrived; future timestamps are clamped to now.
- At most 1,000 events per flush window are kept. When storing fails, the unsaved events (up to 1,000)
  are retried at the next flush.

## Chart overlays (for dashboards and other pages)

`apps/web/src/pages/events/api.ts` exports the pieces every chart needs:

```tsx
import { eventMarkers, thinMarkerLabels, useChangeEvents } from '../events/api';

const events = useChangeEvents({ from, to, service, env, kinds: ['deployment', 'config'], enabled: showEvents });
const markers = thinMarkerLabels(eventMarkers(events.data, { withService: true }), from, to);
<TimeseriesChart series={series} from={from} to={to} markers={markers} />;
```

- `useChangeEvents({ from, to, service?, env?, kinds?, enabled? })` — TanStack Query hook returning up
  to 200 events (`ChangeEvent[]`). Times are rounded to the minute for the query key, so ticking
  time ranges do not refetch every render. `service`/`env` filter like the list API.
- `eventMarkers(events, { withService? })` → `TimeseriesMarker[]` sorted by time and colored by kind
  (`EVENT_KIND_COLORS`). Deployments are labelled with their version (prefixed by the service with
  `withService`), other kinds with a shortened title.
- `thinMarkerLabels(markers, from, to, widthPx = 900)` keeps every line but blanks a label that would
  run into the previous labelled marker on a plot about `widthPx` wide, and shortens labels that would
  run off its right edge; pass a smaller width for narrow charts (the APM service page passes 320).

Used today by the APM service page (merged with the version-derived deploy markers, duplicates
dropped) and the metrics explorer (**Show events** toggle, `?events=1`). A dashboard widget can add
the same toggle and pass `markers` to its `TimeseriesChart`.

## UI

- **Events** (`/events`, Observe › Events): a timeline stacked by kind (drag to zoom), search with the
  query language above, service and env selectors, kind chips with counts, a day-grouped list and an
  event drawer (`?event=<id>`) with the rendered Markdown, tags (click to filter), and links to the
  service page, traces, logs and error tracking around the event (±30 minutes) and to the insights
  of the service. Responders can post annotations (**Post event**); admins can delete events.
- **Chart markers** on the APM service page and in the metrics explorer, as above.
- **Insight detail**: "Changes before this started" lists the correlated events.
- **Monitors** of type `event` count the events that match a search over a window, for example more than
  five `alert_type:error` events in an hour. See [Monitors](monitors.md).
- **Dashboards** draw event counts with the `events` source.

## Limits and known gaps

- The v2 Events API (`/api/v2/events`) and Datadog's event-stream aggregation (`aggregation_key`
  rollups) are not implemented; `aggregation_key` is stored and searchable.
