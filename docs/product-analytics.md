# Product analytics

Product analytics shows what people do in your product and why. Applications send **events** (a
page view, "Order Completed") and **traits** (plan, company) with any Segment library or the HTTP
API. Opsvorn resolves them into **people** across devices and sessions, and answers the usual
product questions: trends, funnels, retention, user paths, experiments, profiles and segments.

It sits next to the rest of Opsvorn, which makes it more useful than a stand-alone tool:

- **"Why did they drop?"** compares the people who left a funnel step with those who continued.
  It looks at their session's real performance from [Opsvorn RUM](telemetry/rum.md) (slow page loads,
  sluggish interactions, slow API calls, JavaScript errors), and at browser, device, country, app
  version, feature flags and traits. Each dropped person links to their RUM session.
- **Every chart is annotated** with the deploys, feature flag changes and incidents of its range,
  so "conversion fell on Tuesday" lines up with "checkout v2.31 shipped on Tuesday".
- **Product monitors** watch a metric or a funnel's conversion and notify channels or **page the
  on-call** of a service, like any other Opsvorn alert.
- **Sites already instrumented with Opsvorn RUM** get page views, actions and identified users
  without sending anything twice.

| Piece | Where |
| --- | --- |
| Segment-compatible intake (`/segment/v1/*`) and native intake | `apps/server/src/api/analytics.ts`, `telemetry/analytics/segment.ts` (normalisation), `ingest.ts` |
| Identity resolution and merges | `telemetry/analytics/identity.ts` |
| History import (Amplitude, Mixpanel, Segment archives) | `telemetry/analytics/importer.ts` |
| Sources and write keys | `telemetry/analytics/sources.ts` |
| Insights, funnels, why, retention, paths, experiments | `insights.ts`, `funnels.ts`, `why.ts`, `retention.ts`, `paths.ts`, `experiments.ts` |
| People, groups, segments, catalog, saved analyses | `users.ts`, `segments.ts`, `defs.ts`, `saved.ts`, `overview.ts` |
| Monitors | `telemetry/analytics/monitors.ts` |
| RUM bridge, retention, background loops | `bridge.ts`, `prune.ts`, `runtime.ts` |
| Shared query helpers (filters, ranges, SQL) | `filters.ts`, `sqlutil.ts`, `types.ts` |
| HTTP API (`/api/v1/analytics/*`) | `apps/server/src/api/analytics.ts` |
| Web UI (`/product-analytics/*`) | `apps/web/src/pages/product-analytics/` |
| Demo data (the Acme shop) and dev server | `apps/server/scripts/demo-analytics.ts`, `scripts/dev-analytics.ts` |
| Tests and benchmark | `apps/server/test/analytics-*.test.ts` |

## Quick start

1. Open **Product analytics → Setup** and create a **source** for each app that sends data (your
   website, iOS app, backend). Each source has its own **write key** (`vwk_…`).
2. Point a Segment library at Opsvorn with that key; the Setup page shows ready-to-paste snippets.
   For a website:

   ```js
   import { AnalyticsBrowser } from '@segment/analytics-next';

   export const analytics = AnalyticsBrowser.load(
     { writeKey: 'vwk_…', cdnURL: 'https://opsvorn.example.com/segment' },
     { integrations: { 'Segment.io': { apiHost: 'opsvorn.example.com/segment/v1', protocol: 'https' } } },
   );

   analytics.page();
   analytics.identify('user_123', { email: 'ada@example.com', plan: 'pro' });
   analytics.track('Order Completed', { revenue: 42.5, currency: 'USD' });
   ```

3. Events appear in **Events → Live** within a second. Build a funnel, save it, and add a monitor.

Already on Segment? Load a second library instance pointed at Opsvorn; the payloads are the same.

## Concepts

- **Event**: something a person did, with a name, a time and properties. `track` calls are events
  named by the call; `page` calls become `$pageview` events and `screen` calls `$screen` events.
- **Person**: everyone Opsvorn can tell apart. A person starts as an anonymous visitor and becomes
  **identified** once a `userId` is known. All their devices and anonymous visits are merged into one
  person (see [Identity](#identity)).
- **Distinct id**: the identifiers that point at a person: `u:<userId>` and `a:<anonymousId>`.
- **Traits** (user properties): the latest known facts about a person, from `identify` calls, plus
  built-in ones Opsvorn keeps up to date: `$browser`, `$os`, `$device`, `$country`, `$version`, and
  the first-touch `$initial_referrer`, `$initial_referring_domain`, `$initial_page` and
  `$initial_utm_*`.
- **Group**: an account or company (`group` call). Traits are stored on the group, and the person's
  `$group_id` is set.
- **Session**: a visit, from the session id the library sends (see below). Sessions carry the
  browser, device, page and event counts, and, when recorded by Opsvorn RUM, the performance facts
  used by "why did they drop?".
- **Source**: an app that sends data, with its own write key, allowed origins and rate limit.

Built-in event properties are addressable like any other: `$browser`, `$os`, `$device`,
`$country`, `$version`, `$page` (path), `$url`, `$referrer`, `$type`, `$session_id`, `$user_id`,
`$anonymous_id` and `$group_id`. Nested properties use dots (`cart.items`).

## Sending data

### Sources and write keys

A source's write key is accepted in any of the places Segment libraries put it:

- the HTTP Basic user name (`-u 'vwk_…:'`), which is what the Segment libraries send;
- an `X-Opsvorn-Key` header or `Authorization: Bearer vwk_…`;
- a `?writeKey=` query parameter;
- a `writeKey` field in the body, or on the first message of a batch.

Opsvorn ingest keys and API keys work too, for server-side senders that already have one; their events
are attributed to no source. Browser sources can list **allowed origins**: requests from other
origins are rejected with 403. Disabling a source rejects its key; rotating it issues a new key
immediately and the old one stops working.

### Segment libraries

The intake implements the Segment HTTP tracking API, so the official libraries work unchanged.

| Library | Configuration |
| --- | --- |
| analytics.js / analytics-next (browser) | `cdnURL: '<opsvorn>/segment'` and `integrations['Segment.io'] = { apiHost: '<opsvorn host>/segment/v1', protocol }`. The settings the library fetches on load come from `GET /segment/v1/projects/<writeKey>/settings`. |
| analytics-node | `new Analytics({ writeKey, host: '<opsvorn>', path: '/segment/v1/batch' })` |
| analytics-python | `analytics.host = '<opsvorn>/segment'` |
| analytics-swift / analytics-kotlin | `apiHost` and `cdnHost` set to `<opsvorn host>/segment/v1` |

The Setup page shows complete snippets for each, filled in with the source's key and Opsvorn's
public URL (`OPSVORN_BASE_URL`).

### HTTP API

Every Segment call type has its endpoint, and `batch` takes up to 500 KB of mixed messages:

```sh
curl -X POST 'https://opsvorn.example.com/segment/v1/batch' \
  -u 'vwk_…:' \
  -H 'Content-Type: application/json' \
  -d '{
    "batch": [
      { "type": "identify", "userId": "user_123", "traits": { "email": "ada@example.com", "plan": "pro" } },
      { "type": "track", "userId": "user_123", "event": "Order Completed", "properties": { "revenue": 42.5 } },
      { "type": "page", "anonymousId": "8b1f…", "name": "Pricing", "properties": { "path": "/pricing" } }
    ]
  }'
```

| Endpoint | Call |
| --- | --- |
| `POST /segment/v1/track` (or `/t`) | `{ userId \| anonymousId, event, properties }` |
| `POST /segment/v1/page` (`/p`), `/screen` (`/s`) | `{ userId \| anonymousId, name, category, properties }` |
| `POST /segment/v1/identify` (`/i`) | `{ userId?, anonymousId?, traits }` |
| `POST /segment/v1/group` (`/g`) | `{ userId \| anonymousId, groupId, traits }` |
| `POST /segment/v1/alias` (`/a`) | `{ previousId, userId }` |
| `POST /segment/v1/batch` | `{ batch: [...] }` |

Bodies may be compressed (gzip, deflate or brotli). The response is Segment's
`{ "success": true }`; invalid messages in a batch are skipped rather than failing the whole batch,
and a request with no valid message is a 400. The routes answer CORS preflights for any origin;
allowed origins are enforced per source. `/segment/v1/import` is an alias of `batch`.

**Native intake.** `POST /api/v1/analytics/events` takes the same messages (one, an array, or
`{ batch }`, with `type` defaulting to `track`), authenticated with an Opsvorn API key, ingest key or
session. It answers with what was stored and why anything was rejected:

```sh
curl -X POST 'https://opsvorn.example.com/api/v1/analytics/events' \
  -H 'X-Opsvorn-Key: <ingest key>' -H 'Content-Type: application/json' \
  -d '[{ "event": "Report Exported", "userId": "user_123", "properties": { "format": "csv" } }]'
# {"success":true,"accepted":1,"stored":1,"duplicates":0,"errors":[]}
```

### How messages are read

- **Time.** `timestamp` (or `originalTimestamp`) is when the event happened; when the library also
  sends `sentAt`, the device clock skew (`receivedAt − sentAt`) is corrected. Times more than a minute
  in the future are clamped to the time received.
- **Deduplication.** A repeated `messageId` from the same source is stored once, so library retries
  are safe.
- **Context.** The user agent becomes `$browser`, `$os` and `$device`, `context.location.country`
  (or the request's country) becomes `$country`, and `context.app.version` (or a `$app_version`
  property) becomes `$version`. `context.campaign` fills the `utm_*` properties. Opsvorn keeps the
  library, locale, timezone, campaign, app, screen, network and referrer context, and drops the IP
  address and the raw user agent.
- **Pages.** `page` calls become `$pageview` with `name`, `category`, `path`, `url`, `title` and
  `referrer` as properties; `screen` calls become `$screen`.
- **Sessions.** The session is taken from `context.sessionId`, `context.opsvorn.sessionId`, a
  `$session_id` property, or the Amplitude integration's `session_id` (what analytics.js session
  plugins send). Events without one belong to no session.

### Linking with Opsvorn RUM

When the site also runs the [Opsvorn RUM SDK](telemetry/rum.md), the **RUM bridge** turns its data
into product analytics automatically: RUM views become `$pageview` events, custom actions
(`OpsvornRum.addAction`) become track events, and users set with `OpsvornRum.setUser` become identified
people. Each RUM session becomes an analytics session with its performance facts (worst LCP and INP,
error count and top error, API calls slower than a second), and links back to the RUM session
timeline. Synthetic sessions from Opsvorn browser tests are skipped, and individual RUM applications
can be excluded under **Setup → RUM bridge**.

To give Segment events the same session, and so the same performance facts, pass the RUM session
id:

```js
analytics.addSourceMiddleware(({ payload, next }) => {
  payload.obj.context = { ...payload.obj.context, sessionId: OpsvornRum.getSessionId() };
  next(payload);
});
```

### Importing history

Switching from another tool doesn't mean starting from zero. `POST /api/v1/analytics/import` reads
three kinds of exports:

- **Amplitude** exports from the Export API, as JSON lines.
- **Mixpanel** raw event exports, plus people profiles from the Engage API (one per line, or the
  `{ "results": [...] }` response).
- **Segment** archives, as Segment's Amazon S3 destination stores them.

Every record goes through the same pipeline as live data, so identity merges, sessions, the catalog
and daily counts come out as if the events had been sent at the time. Every analysis covers the
imported range.

In the web UI, **Setup → Import history** takes the export files and sends them in chunks. It
accepts JSON lines, a JSON array, or either one gzipped, and shows progress and the lines it could
not read. To import from a script:

```sh
# The Amplitude Export API answers with a zip of gzipped JSON-lines files, one per hour.
for f in amplitude-export/*/*.json.gz; do
  curl -X POST 'https://opsvorn.example.com/api/v1/analytics/import?format=amplitude' \
    -H 'X-Opsvorn-Key: <ingest key>' -H 'Content-Type: application/x-ndjson' \
    -H 'Content-Encoding: gzip' --data-binary @"$f"
done
# {"format":"amplitude","records":5210,"events":5104,"duplicates":0,"profiles":388,"tooOld":0,
#  "skipped":0,"errors":[],"from":1736899200000,"to":1736902799000,"tookMs":812}
```

**Request options**

- `format` is `amplitude`, `mixpanel`, `segment` or `auto` (the default), which recognizes each
  record by its fields.
- `sourceId` attributes the events to a source. Events imported this way are deduplicated together
  with the events that source sends live, so a backfill that overlaps live data stores each event
  only once.

**What happens to records**

- Every record keeps its insert id (`$insert_id`, `insert_id`, `uuid` or `messageId`) as its message
  id. A record without one gets a hash of its content instead, so importing the same file twice
  stores nothing new.
- Records that can't be read are skipped and counted, and the first 20 are reported with their line
  number.
- Events older than the retention period are counted in `tooOld` and are not stored.

| Export | Becomes |
| --- | --- |
| Amplitude `event_type`, `event_time`, `event_properties` | Track events. `[Amplitude] Page Viewed` becomes a `$pageview` with `path`, `url` and `title`. |
| Amplitude `user_id` / `device_id` | User and anonymous id. An event with both merges the device into the user, as live identify calls do. |
| Amplitude `user_properties`, `groups`, `$identify`, `$groupidentify` | Traits as of the event (`$set` and `$setOnce` are applied), group membership and group traits |
| Amplitude `session_id`, `platform`, `os_name`, `device_family`, `device_type`, `country`, `version_name` | Session, `$browser`, `$os`, `$device`, `$country` (country names become ISO codes), `$version` |
| Mixpanel `{ event, properties: { time, distinct_id, … } }` | Track events. `$mp_web_page_view` becomes a `$pageview`. |
| Mixpanel `$user_id` / `$device_id` (simplified ID merge), or `distinct_id` and `$device:` ids (original ID merge) | User and anonymous id |
| Mixpanel `$identify`, `$create_alias` | Merges |
| Mixpanel `$browser`, `$os`, `$device`, `mp_country_code`, `$app_version_string`, `$current_url`, `$referrer` | `$browser`, `$os`, `$device`, `$country`, `$version`, page URL and referrer. Delivery metadata (`token`, `mp_lib`, `$lib_version`, `mp_processing_time_ms` and the like) is dropped. |
| Mixpanel people (`$distinct_id`, `$properties`) | Traits. `$email`, `$name`, `$first_name`, `$last_name`, `$phone`, `$created` and `$avatar` become `email`, `name`, `firstName`, `lastName`, `phone`, `createdAt` and `avatar`. |
| Segment archive messages | The messages themselves. The archived `timestamp` is kept as it is, and `sentAt` is ignored. |

## Identity

Every distinct id maps to exactly one person:

- An anonymous id becomes a new person the first time it is seen.
- A message carrying both a `userId` and an `anonymousId` (the `identify` after login, or any call
  made while logged in) **merges** the anonymous person into the user's person, so everything the
  visitor did before signing up counts towards the user.
- If that device already belongs to a different known user (a shared or family computer), the two
  people stay apart; the device is not handed from one user to the other.
- `alias(previousId, userId)` merges the two unconditionally; use it to join ids from systems that
  never send both at once.

A merge rewrites the merged person's events, sessions and ids to the surviving person, so every
analysis sees one history. Traits are combined with the most recent value of each winning, except
the `$initial_*` first-touch traits, where the earliest wins.

**Multiple Opsvorn instances.** Merges are resolved in memory under a process-wide lock, with a cache
of up to 200,000 distinct ids per process. With several instances behind a load balancer, two
instances can create a person for the same new anonymous id at the same moment, or merge the same
pair concurrently. The database's unique distinct-id constraint keeps every id pointing at one
person, but a visitor's first few events can be attributed to a person that is merged away a moment
later. Route a source's traffic to one instance (sticky by write key) if you need exact first-event
attribution across instances.

## Analyses

### Common options

Every analysis takes:

- **A time range**: `range` (`1h`, `24h`, `7d`, `14d`, `30d`, `90d`, `180d`, `365d`), or absolute
  `from` and `to` (epoch milliseconds or ISO dates). `range` is used when `from` is absent, so a
  saved analysis always shows the latest data. The default is the last 30 days and the maximum is 400.
- **Filters** on event properties (`scope: 'event'`, the default) or on the person's traits
  (`scope: 'user'`), with `eq`, `neq`, `contains`, `not_contains`, `gt`, `gte`, `lt`, `lte`, `set`,
  `not_set`, `in` and `not_in`. Numeric comparisons only match numeric values.
- **A segment** (`segmentId`), to restrict the analysis to its members.
- **Event matchers**: `{ event, filters }`, where `event: '$any'` matches every event.

Charts carry `markers`: the deploys, flag and configuration changes and incidents of the range.

### Insights

Trends of up to 10 series, each an event with filters and a measure: `total` events, `uniques`
(people), `per_user` (events per person), or `sum`, `avg`, `min`, `max`, `p50` and `p90` of a
numeric property. Results are bucketed by UTC hour (ranges up to 31 days), day, ISO week or month.
Options:

- `breakdown` by an event property or a trait: the top values (10 by default, up to 50) and an
  "Other" bucket;
- `compare: true` adds the previous period of the same length;
- `formula` combines the series by letter, for example `B / A * 100` for a conversion rate.

### Funnels

How many people complete a sequence of up to 20 steps within a **conversion window** (24 hours by
default, at most 90 days) that starts at their first step. People enter when they do the first step
inside the range; later steps may fall after the range, within the window.

| Order | Meaning |
| --- | --- |
| `ordered` (default) | Steps in order, other events allowed in between. When several attempts are possible, the latest qualifying start wins, which leaves the most of the window for the next steps. |
| `strict` | Steps back to back; repeating the current step is allowed, any other event breaks the chain. |
| `any` | Every step within the window, in any order (step *k* means steps 1 to *k* are all done). |

The result has each step's count and conversion, the time to convert (median, p90 and a
histogram), the conversion over time by entry date, and optionally a breakdown. **People** lists who
converted, dropped or reached a step, with their RUM session when there is one. At most 2,000 events
per person are considered.

### Why did they drop?

For a funnel step, Opsvorn compares the people who stopped there with the people who continued, over:

- **performance** of their session from Opsvorn RUM: page load (LCP: under 2.5 s, 2.5–4 s, over 4 s),
  interaction latency (INP: under 200 ms, 200–500 ms, over 500 ms), slow API calls (named, such as
  `POST /api/checkout`) and JavaScript errors (named by the top error);
- **environment**: browser, OS, device, country and app version;
- **feature flags** on the step event, sent as `$feature/<flag>` or `flag_<flag>` properties, or a
  `flags` / `$flags` / `featureFlags` object;
- **traits** with few distinct values (plan, role, …).

An attribute is reported when the people who have it drop off significantly more than everyone else:
a one-sided two-proportion z-test with z ≥ 1.96 and a drop rate at least 1.2 times the rest's. Up to 8
factors are ranked by the number of drop-offs they explain, each with example people linked to
their sessions. In the funnel UI, drag across the conversion chart to ask why only for that window.

### Retention

Of the people who did a **start event** in a period (UTC day, ISO week or month), how many did a
**return event** in each following period.

- `first_time` (default): cohorts of people whose first-ever start event falls in the range, that
  is, new users;
- `recurring`: a person joins the cohort of every period in which they did the start event.
- `bounded` (default) counts a return in that exact period; unbounded counts it "in that period or
  later".

The defaults are 14 days, 8 weeks or 6 months of cohorts, at most 60.

### User paths

The sequences of pages and events people follow **after** a start event, **before** an end event,
or from their **first** event in the range. Steps are pages (`$pageview` by path, `$screen` by
name), events, or both. Consecutive repeats collapse into one step and each journey covers up to 24
hours. The result is a Sankey graph of 2 to 10 steps with the most common nodes of each step (the
rest grouped as "Other"), the links between them, where people stopped, and the most common
complete paths.

### Experiments

Compare the conversion of people exposed to each variant of a feature flag or A/B test. The
**exposure** is an event with filters (for example `experiment_viewed` where
`experiment_id = one_page_checkout`), and `variantProperty` names the property holding the variant.
A person's variant is the value on their first exposure in the range, and they convert if they do
the **goal** event within the window after it (7 days by default). Each of up to 20 variants is
compared with the control using a two-sided two-proportion z-test, with its lift, a 95% confidence
interval for the difference in conversion rate, and a p-value (significant below 0.05).

### People and profiles

**People** lists persons by last seen, searchable by user id, person id, email or name, and
filterable by segment or by identified and anonymous. A **profile** shows the person's traits,
distinct ids, group, daily activity, top events, the segments they belong to, their sessions (with
RUM performance and a link to the RUM session), and their event timeline.

### Segments

Saved groups of people, defined by up to 20 conditions combined with `all` or `any`:

- a trait condition, such as `plan = pro`;
- a behaviour condition: did an event (with filters) at least *n* times (`gte`), fewer than *n*
  times (`lt`) or exactly *n* times (`eq`, where `eq 0` means never) in the last *d* days.

Segments can filter any analysis and monitor. Their sizes are snapshotted daily for a trend; days
before the segment existed are backfilled by evaluating the definition as of that day, with current
traits, so backfilled sizes are approximate.

### Catalog and saved analyses

The **event catalog** lists every event and property with its volume, first and last seen, and
types. Events can be described, tagged, marked verified or hidden (hidden ones drop out of pickers).
Any analysis can be **saved** with a name and description and pinned to the overview; the UI keeps
the full query in the URL, so links can be shared.

## Monitors

A product monitor evaluates a metric over a sliding **window** and alerts when a **condition**
holds:

- the metric is an insight series (any measure, filters and segment) or a funnel's conversion
  (in %, with its own conversion window, 60 minutes by default);
- the condition is a **threshold** (`above` or `below` a value), or a **change** (`drop` or `rise`
  by a percentage against the same window one day or one week earlier).

| Option | Default | Meaning |
| --- | --- | --- |
| `windowMinutes` | 60 | Length of the evaluated window (up to 30 days). |
| `lagMinutes` | 0 | Ignore the most recent minutes, for late events and conversions still in flight. |
| `minSample` | 0 | Below this many events (or people entering the funnel), the result is `no_data` instead of a false alarm. |
| `intervalMinutes` | 5 | How often it is evaluated. |
| `action` | `notify` | `notify` sends to notification channels; `page` raises an Opsvorn alert on a service, which pages its on-call through the escalation policy. |

A `no_data` result neither opens nor resolves an alert, and a change condition with no baseline is
`no_data`. When the metric recovers, the monitor resolves its alert (paged alerts use the
deduplication key `analytics:<monitor id>` and the `analytics` alert source). Every evaluation is
kept for 30 days and drawn on the monitor page with its threshold; **Preview** evaluates a draft
over the last 24 windows before you save it. The monitor loop runs every minute on the leader
instance.

```sh
curl -X POST 'https://opsvorn.example.com/api/v1/analytics/monitors' \
  -H 'Authorization: Bearer <api key>' -H 'Content-Type: application/json' \
  -d '{
    "name": "Checkout conversion",
    "query": { "kind": "funnel", "steps": [{ "event": "checkout_started" }, { "event": "order_completed" }], "windowMinutes": 30 },
    "condition": { "type": "threshold", "op": "below", "value": 70 },
    "windowMinutes": 30, "lagMinutes": 5, "minSample": 15,
    "action": "page", "serviceId": "<payments service id>", "severity": "critical"
  }'
```

## API reference

All routes are under `/api/v1` and take a session or API key; changes are audited.

| Route | Purpose |
| --- | --- |
| `GET /analytics/overview` | Events in the last 24 hours, daily, weekly and monthly active people, identified share, daily activity, top events and pages |
| `GET /analytics/events/live` | Most recent events (`limit`, `name`, `sourceId`, and `after` to poll) |
| `POST /analytics/insights` | Trends |
| `POST /analytics/funnels`, `/funnels/persons`, `/funnels/why` | Funnels, their people, drop-off explanations |
| `POST /analytics/retention` | Retention cohorts |
| `POST /analytics/paths` | User paths |
| `POST /analytics/experiments` | Experiment results |
| `GET /analytics/users`, `/users/:id`, `/users/:id/events` | People, a profile, its timeline |
| `GET /analytics/groups` | Groups |
| `GET`, `PATCH /analytics/defs/events`, `/defs/properties`; `GET /analytics/defs/values` | Catalog and property values |
| `GET`, `POST`, `PATCH`, `DELETE /analytics/segments[/:id]`; `POST /analytics/segments/preview` | Segments |
| `GET`, `POST`, `PATCH`, `DELETE /analytics/saved[/:id]` | Saved analyses |
| `GET`, `POST`, `PATCH`, `DELETE /analytics/monitors[/:id]`; `POST /analytics/monitors/preview`, `/monitors/:id/evaluate` | Monitors |
| `GET`, `POST`, `PATCH`, `DELETE /analytics/sources[/:id]`; `POST /analytics/sources/:id/rotate`, `/sources/:id/test` | Sources and write keys |
| `GET`, `PUT /analytics/settings`; `POST /analytics/settings/bridge/reset` | Intake endpoints, RUM bridge settings |
| `POST /analytics/events` | Native intake |
| `POST /analytics/import` | History import (`format`, `sourceId`); JSON lines or a JSON array, optionally gzipped |

## Web UI

**Product analytics** in the navigation has an overview, Insights, Funnels, Retention, Paths,
Experiments, People (with profiles), Segments, Events (live stream and catalog), Monitors, Saved and
Setup (sources, snippets, RUM bridge, history import). Funnels show the drop-off explanation in a drawer, with
links to the people and their RUM sessions. The overview's live feed lists calls in arrival order and
marks events that arrived more than a minute after they happened (mobile batches, offline queues).
Chart annotations are colored by kind (deploy, flag, other change, incident); a label shows only
where it fits, with a `+N` count of the nearby changes it stands for.

## Data retention and configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPSVORN_ANALYTICS_RETENTION_DAYS` | 395 | Events, sessions, daily counts and segment sizes older than this are deleted, in batches. People and their traits are kept. |
| `OPSVORN_ANALYTICS_RATE_LIMIT` | 2000 | Events per second per source (token bucket, bursts up to 10 times). Above it the intake answers 429 with `Retry-After`. |
| `OPSVORN_BASE_URL` | | Public URL shown in the Setup snippets. |

Background work runs on the leader instance only: the monitor loop (every minute), the RUM bridge
(every 15 seconds, up to 5,000 RUM events per pass within a 5-second budget), daily segment size
snapshots, and retention pruning. On embedded PGlite, which has no autovacuum, a maintenance pass
also runs every 5 minutes. It vacuums and analyzes the analytics tables wherever autovacuum's default
thresholds would. This keeps the planner's statistics current and reuses the space of pruned events
and merged identities. Postgres does this itself.

## Limits

| Limit | Value |
| --- | --- |
| Request body | 1 MB (413 above), 4 MB decompressed |
| Import request body | 16 MB, 64 MB decompressed (`OPSVORN_INTAKE_MAX_BODY_MB`, `OPSVORN_INTAKE_MAX_DECOMPRESSED_MB`); the web UI sends files in chunks of about 2 MB |
| Import record | 256 KB per line |
| Message / batch | 32 KB / 500 KB |
| Event and property names | 200 characters |
| User, anonymous, group and message ids | 255 characters |
| Properties per event | 200 |
| Series per insight | 10 |
| Funnel steps | 20 |
| Funnel conversion window | 90 days |
| Breakdown values | 50 (10 by default) |
| Filters per query | 25 |
| Segment conditions | 20 |
| Experiment variants | 20 |
| Time range | 400 days (hourly buckets: 31 days) |

## Performance

Queries are computed from the raw events, so there is nothing to pre-aggregate or backfill when a
question changes. `apps/server/test/analytics-bench.test.ts` measures them on a realistic data set:
the Acme demo shop simulation (52,000 shoppers over 30 days, with sessions, identities across web and
iOS, a server-side order pipeline, an experiment and a regression). About 1 million events go through
the normal intake pipeline, then every analysis is queried through the HTTP API. Each time is the
median of three runs. Both backends ran one after the other on a shared development laptop (Apple
silicon, 8 cores) while other work kept the load average between 12 and 21. Postgres ran locally with
its default settings.

| Data set | PGlite (in memory) | Postgres |
| --- | --- | --- |
| Events | 1,000,860 | 1,007,777 |
| People (identified) | 52,973 (28,754) | 52,964 (28,684) |
| Sessions | 169,165 | 170,237 |
| Database size | 1019 MB | 1021 MB |
| Ingest | 59.2 s (16,920 events/s) | 37.9 s (26,557 events/s) |

| Query | PGlite | Postgres | Notes |
| --- | ---: | ---: | --- |
| Overview (30 days) | 1.4 s | 1.1 s |  |
| Insight: pageviews per day | 354 ms | 491 ms |  |
| Insight: unique viewers vs previous period | 1.5 s | 993 ms |  |
| Insight: pageviews by browser | 1.1 s | 931 ms |  |
| Insight: revenue p90 by plan (user property) | 383 ms | 212 ms |  |
| Insight: hourly, 3 series and a formula | 26 ms | 23 ms |  |
| Funnel: 4 steps, 30 days | 1.5 s | 1.0 s | 49,624 people entered |
| Funnel: 4 steps by browser | 1.6 s | 1.1 s |  |
| Funnel: strict order | 2.7 s | 1.9 s |  |
| Funnel: people who dropped at checkout | 1.4 s | 1.0 s |  |
| Why did they drop? (checkout, 30 days) | 2.3 s | 1.5 s | 8 factors, led by plan = free |
| Retention: new users, daily | 1.9 s | 1.3 s |  |
| Retention: recurring, weekly | 1.2 s | 880 ms |  |
| Paths: after a search | 1.1 s | 831 ms |  |
| Paths: from the first event | 908 ms | 448 ms |  |
| Experiment: one-page checkout | 129 ms | 108 ms |  |
| People: most recent 50 | 7 ms | 15 ms | of 52,973 |
| People: search | 108 ms | 41 ms |  |
| Profile | 2 ms | 2 ms |  |
| Profile: event timeline | 1 ms | 2 ms |  |
| Segment preview: 3+ orders in 30 days | 63 ms | 20 ms |  |
| Segment preview: pro and carted, no order | 748 ms | 91 ms |  |
| Event catalog | 3 ms | 4 ms |  |
| Property values (utm_source) | 10 ms | 7 ms |  |
| Live events | 4 ms | 2 ms |  |
| Monitor: checkout conversion (30 min) | 6 ms | 3 ms |  |
| Monitor: revenue vs last week (1 day) | 6 ms | 3 ms |  |
| Monitor preview: 24 points of 1 day | 50 ms | 35 ms |  |

- **Lookups and monitors are interactive.** People, profiles, timelines, the catalog, property
  values, live events, hourly insights and every monitor evaluation take between a few milliseconds
  and about 0.1 s, so the monitor loop can evaluate hundreds of monitors a minute. Experiments and
  segment previews take about 0.1 s, or 0.75 s on PGlite for a segment that excludes an event.
- **Thirty-day analyses that read every event miss the target of about 1 s, though most come
  close.** At 1 million events, daily insights take under 0.5 s. Most of the others take 0.9–1.6 s
  on PGlite and 0.4–1.1 s on Postgres. Strict-order funnels, "why did they drop?" and daily retention
  take 1.9–2.7 s on PGlite and 1.3–1.9 s on Postgres. Times grow with the events in range: on
  200,000 events the same analyses take 0.1–0.5 s, and narrower ranges and event filters are
  proportionally faster.
- **Machine load matters more than the backend.** An earlier run, while the load average was 35–90,
  took about 4 times as long on PGlite and 5 times as long on Postgres (2–12 times, depending on the
  query). Ingest ran at 3,300 and 2,700 events per second.
- **The PGlite maintenance pass** took 1.3 s after ingesting 1 million events. It vacuums and
  analyzes the tables (see
  [Data retention and configuration](#data-retention-and-configuration)). In a 200,000-event probe it
  moved individual query times by up to about 40% in either direction, with no consistent trend. It
  is not a speed-up by itself: it keeps the planner's statistics current and reuses space on
  long-running servers.
- **What would bring the long scans under 1 s:**
  - a narrow per-event projection: event rows average about 650 bytes, mostly the context and
    properties JSON that full scans read;
  - daily rollups per person for the common analyses.

  A larger `work_mem` did not help.
- The demo seed loads 5,000 shoppers (about 95,000 events) in about 5 s.

Run it with `OPSVORN_ANALYTICS_BENCH=1` (or the number of shoppers):

```sh
cd apps/server && OPSVORN_ANALYTICS_BENCH=1 pnpm exec vitest run test/analytics-bench.test.ts --reporter=default
```

Set `OPSVORN_ANALYTICS_BENCH_DATABASE_URL` to an empty Postgres database to time Postgres instead.
`--reporter=default` keeps the printed table when Vitest runs under an AI agent: its agent reporter
hides the console output of passing tests.

## Development

- `PORT=4035 pnpm --filter @opsvorn/server exec tsx scripts/dev-analytics.ts` starts Opsvorn in memory on
  `PORT` with the Acme demo: 30 days of shoppers on the web and iOS; web 1.42.0, whose slow payment
  confirmations dent the checkout funnel for a day until the 1.42.1 hotfix; a one-page checkout
  experiment that wins; a winter sale newsletter that runs into a card processor outage; segments and
  saved analyses; and monitors that page the payments on-call and notify an ops channel through a
  local webhook sink (deliveries print in the server log). New shoppers start visits every 20
  seconds, and each of their calls is sent when it happens. Log in as `demo@example.com` /
  `opsvorn-demo`.
- `scripts/demo-analytics.ts` holds the simulation (`AcmeSim`), which the Opsvorn demo also uses.
- Tests: `apps/server/test/analytics-*.test.ts` cover intake and normalisation, identity merges,
  every analysis, monitors and paging, the RUM bridge, history import, the demo's live feed and the
  HTTP API.

## Known limitations

- Identity merges across several instances are only partly coordinated (see
  [Identity](#identity)).
- A visitor seen only through RUM, without `setUser`, becomes a new anonymous person each session.
- Backfilled segment sizes use current traits.
- Monitors have no recovery hysteresis: a metric hovering at the threshold can open and resolve
  alerts repeatedly; use a longer window or a `minSample`.
- There are no heatmaps: RUM click actions carry no page coordinates yet.
- Thirty-day analyses over 1 million events take 1–3 s, above the target of about 1 s (see
  [Performance](#performance)).
- The importer reads Amplitude, Mixpanel and Segment archive exports. Exports from other tools
  (Heap, PostHog, Google Analytics) can be converted to Segment messages and imported with
  `format=segment`.
- Imports rebuild identity merges only from what the export contains:
  - Amplitude events that carry both ids;
  - Mixpanel `$identify` and `$create_alias` events;
  - Mixpanel events with simplified ID merge ids.

  A merge the other tool made in some other way is not repeated.
