# Logs

Opsvorn stores, processes, searches and analyzes logs next to its uptime checks, traces and metrics.
Logs arrive through the intake endpoints (OTLP, Datadog, Loki… see the intake docs). Each log then
runs through your **pipelines**, which parse, enrich, redact or drop it. The stored log can be
searched with the shared search language, watched live, grouped into **patterns** and aggregated
into timeseries. Dashboards and log monitors use the same aggregation API.

| Piece | Where |
| --- | --- |
| Store (`writeLogs`), retention | `apps/server/src/telemetry/logs/store.ts`, `normalize.ts`, `fingerprint.ts` |
| Pipelines and processors | `telemetry/logs/pipelines.ts`, `processors.ts`, `grok.ts`, `arithmetic.ts`, `useragent.ts`, `values.ts` |
| Queries (search, histogram, facets, fields, patterns, context) | `telemetry/logs/query.ts`, `fields.ts`, `search.ts` |
| Analytics (`aggregateLogs`) | `telemetry/logs/aggregate.ts` |
| Live tail | `telemetry/logs/tail.ts` |
| Background loops | `telemetry/logs/runtime.ts` |
| HTTP API (`/api/v1/logs/*`) | `apps/server/src/api/logs.ts`, request schemas in `telemetry/logs/validation.ts` |
| Types shared with the web UI (`@shared/logs`) | `apps/server/src/shared/logs.ts` |
| Web UI (`/logs/*`) | `apps/web/src/pages/logs/` |

## Data model

A log has a fixed set of **reserved fields**, plus free-form **tags** and **attributes**.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | bigint | Increasing with insertion. The API returns it as a string. |
| `timestamp` | timestamptz (`ts`) | When the event happened. Clamped at intake (see [Ingest](#ingest)). |
| `status` | text | One of `critical`, `error`, `warn`, `info`, `debug`, `trace`. |
| `service`, `host`, `source`, `env` | text, nullable | At most 255 characters each. `source` is the technology (`nginx`, `postgres`, `python`…). |
| `message` | text | At most 64 KB. |
| `attributes` | jsonb | Structured data: `{"http": {"status_code": 502}, "duration": 812}`. Searched as `@http.status_code`. |
| `tags` | jsonb (`string → string`) | Low-cardinality labels such as `team:payments` or `region:eu`. Searched by bare name (`team:payments`). |
| `trace_id`, `span_id` | text, nullable | Lowercase hex, 32 and 16 characters. Links the log to APM. |
| `fingerprint` | text | Hash of the service and the message's pattern template (see [Patterns](#patterns-and-fingerprints)). |
| `observed_at` | timestamptz | When Opsvorn received the log. |

**Tags or attributes?** Tags are flat strings meant for slicing (team, region, version, cluster).
Attributes hold everything else, including nested objects and numbers. An attribute path such as
`@http.status_code` first looks for a literal flat key `"http.status_code"` and then for the nested
path `http → status_code`. That way, logs from flat (OTLP-style) senders and nested (JSON) senders
both match.

**Statuses.** Every status is normalized to one of the six values above. Intake and the status
remapper accept:

- Level names: `fatal`, `panic`, `emerg` and `alert` → critical; `err` and `severe` → error; `warning` → warn; `notice` and `informational` → info.
- Syslog severities `0`–`7`.
- OpenTelemetry severity numbers `8`–`24`.
- pino/bunyan numeric levels (`10`–`60`) in JSON logs.

Anything else becomes `info`.

**Full-text index.** The `search` column is a generated `tsvector`:
`to_tsvector('simple', message) || to_tsvector('simple', translate(message, '/?&=:#', '      '))`.
The second part splits URLs and key=value text into words, so `checkout` matches
`GET /api/checkout?id=7`. The column has a GIN index. Free-text queries never scan messages with
`LIKE` unless they contain wildcards.

**Indexes.**

| Index | Used for |
| --- | --- |
| `logs_ts_idx (ts, id, status)` | Time-ordered search, keyset paging, live-tail polling, retention. The trailing `status` lets the histogram run as an index-only scan. |
| `logs_service_ts_idx (service, ts, status)`, `logs_host_ts_idx (host, ts)` | `service:` / `host:` filters, context views |
| `logs_trace_idx (trace_id)` | `trace_id:<id>` lookups from the APM trace view |
| `logs_fingerprint_ts_idx (fingerprint, ts)` | `fingerprint:<value>` (the Patterns view's drill-down) |
| `logs_search_idx` (GIN on `search`) | Free text and phrases |

**Other tables.**

- `log_pipelines (id, name, filter, position, enabled, processors jsonb, created_at, updated_at)`.
- `log_saved_views (id, name, query, columns jsonb, time_range, created_by → users (set null), created_at, updated_at)`.

### Patterns and fingerprints

Logs with the same structure share a **pattern**. Opsvorn builds a template from the message by
masking variable parts in a single left-to-right pass:

| Token | Masks |
| --- | --- |
| `"<*>"` / `'<*>'` | Quoted values. JSON keys (a quote followed by `:`) are kept. |
| `<date>` | ISO 8601 dates and date-times, access-log dates (`10/Oct/2024:13:55:36 +0000`) |
| `<time>` | Clock times (`13:55:36.120`) |
| `<uuid>` | UUIDs |
| `<email>` | Email addresses |
| `<ip>` | IPv4 addresses with an optional port |
| `<hex>` | `0x…` numbers, and runs of 8 or more hex digits that contain a digit (hashes, ids) |
| `<num>` | Numbers not glued to a preceding word (`took 12ms` → `took <num>ms`) |
| `<*>` | Other words that contain digits (`pod-7f9c`, `user_42`, `v2`) |

Only the first line is used, cut at 1,000 characters. When the first line is short (under 12
characters) or ends with `:` (`Traceback (most recent call last):`), the second line is included
too. The fingerprint is a 64-bit hash of `service + template`, stored as 16 hex characters. The
same message shape from two services gives two patterns.

### Retention

Logs are kept for `logsDays` days (telemetry retention setting; default 7, range 1–400). The
`logs-retention` loop runs on the leader node every 5 minutes, first 30 s after startup. It deletes
expired logs in batches of 5,000 (oldest first, via an id subselect) for at most 20 s per run; the
next run continues where it stopped. Intake rejects logs that are already older than the retention.
It caches the retention value for a minute.

The embedded PGlite database has no autovacuum. On PGlite, the same loop also runs
`VACUUM (ANALYZE) logs` at most once an hour. This makes the space of pruned logs reusable and
refreshes the planner statistics. It also sets the visibility map that index-only histogram scans
need. On Postgres, autovacuum does this work.

## Ingest

```ts
import { writeLogs } from './telemetry/logs/store';

const result = await writeLogs(ctx, records); // records: LogInput[]
// → { accepted: number, rejected: number, errors?: string[] }
```

`LogInput` is defined in `telemetry/types.ts`: `{ timestamp (epoch ms), status, message, service,
host, source, env, attributes, tags, traceId, spanId }`. Every intake protocol converts its payload
to this shape and calls `writeLogs`.

Contract:

- Bad records are rejected one by one and never throw. `errors` lists up to 20 reasons (`log 3:
  timestamp … is older than the log retention`).
- Logs dropped by an exclusion processor count as **accepted**.
- `writeLogs` throws only when the database fails. In that case the caller should answer 5xx so
  the sender retries.

For each record, `writeLogs`:

1. **Normalizes** it.
   - `status` goes through `normalizeLogStatus` (fallback `info`).
   - The message is cut at 64 KB.
   - Attributes are deep-copied into plain JSON. Limits: 64 KB of JSON in total, strings 16 KB,
     16 levels, 1,000 array items, 256-character keys. Keys are dropped one by one until the rest
     fits.
   - Tags are capped at 100.
   - Names are cut at 255 characters. Control characters are removed.
   - Trace and span ids are normalized (hex, UUID or Datadog decimal → lowercase hex; all-zero → null).
2. **Parses JSON messages.** If the record has no attributes and the message is a JSON object
   (`{"level":"error","msg":"payment declined","trace_id":"…"}`), the object becomes the attributes.
   Well-known keys fill the reserved fields:

   | Field | Keys |
   | --- | --- |
   | Message | `message`, `msg`, `log` |
   | Status | `level`, `severity`, `loglevel`, `log_level`, `levelname`, `log.level`, `status`, `severity_number`, `severity_text` (only while the status is still the default `info`) |
   | Service | `service`, `service.name`, `dd.service`, `app`, `application` |
   | Host | `host`, `hostname`, `host.name`, `syslog.hostname` |
   | Env | `env`, `environment`, `dd.env`, `deployment.environment` |
   | Source | `source`, `ddsource`, `logger`, `logger.name`, `logger_name` |
   | Trace id | `trace_id`, `traceId`, `traceid`, `dd.trace_id`, `trace.id`, `otel.trace_id` |
   | Span id | `span_id`, `spanId`, `spanid`, `dd.span_id`, `span.id`, `otel.span_id` |
   | Timestamp | `timestamp`, `@timestamp`, `time`, `ts`, `date`, `datetime` |

   The message key is removed from the attributes; the other keys stay.
3. **Runs the pipelines** (see [Pipelines](#pipelines)).
4. **Finalizes** the log.
   - Timestamps more than 10 minutes in the future become the intake time.
   - Logs older than the retention are rejected.
   - If a processor changed the log, the size caps are applied again.
   - Anything cut is listed in the `_truncated` attribute (`["message", "attributes"]`).
   - The fingerprint is computed.
5. **Inserts** in statements of up to 1,000 rows (12 parameters each). If Postgres rejects a
   statement because of one row (data errors such as invalid JSON escapes), the batch is bisected.
   Only the bad rows are rejected.
6. **Publishes** the stored logs to live-tail subscribers in this process. This only happens when
   someone is tailing.

## Searching logs

Every logs endpoint takes a `query` in the shared search language. The same language is used by span
search, pipeline filters and the live tail. The parser is in
[`apps/server/src/shared/search.ts`](../../apps/server/src/shared/search.ts).

| Query | Matches |
| --- | --- |
| `service:checkout status:error` | Both terms (implicit AND) |
| `service:(web OR api)` | Either value |
| `-env:dev`, `NOT env:dev` | Exclusion. Logs without an `env` also match. |
| `connection reset` | Both words anywhere in the message |
| `"connection reset by peer"` | The exact phrase |
| `time*out`, `host:web-*` | Wildcards (`*`, `?`) in free text or values |
| `@http.status_code:>=500` | Numeric comparison on an attribute (`>`, `>=`, `<`, `<=`) |
| `@user.roles:admin` | Also matches when the attribute is a list and one of its elements is `admin` |
| `@duration:[100 TO 250]` | Inclusive range (`{ }` exclusive, `*` open) |
| `team:payments` | A tag (any bare name that is not a reserved field) |
| `env:*`, `@user.id:*` | The field exists |
| `trace_id:4bf92f3577b34da6a3ce929d0e0e4736` | Logs of one trace (what the APM trace view uses) |
| `fingerprint:9f3c2a7d1e0b4c55` | Logs of one pattern |
| `timestamp:>=2026-12-01T10:00:00Z` | Time comparison on the reserved `timestamp` field |
| `(status:error OR status:critical) AND NOT host:db-1` | Boolean logic with parentheses |

Notes:

- **Reserved fields:** `status`, `service`, `host`, `source`, `env`, `message`, `trace_id`,
  `span_id`, `fingerprint` and `timestamp`.
- **Case:** `status`, `trace_id`, `span_id` and `fingerprint` ignore case. Other exact values are
  case-sensitive. Wildcards and free text ignore case.
- **Numbers:** A numeric-looking value also matches numerically, so `@http.status_code:500` matches
  both `500` and `"500"`.
- **Free text** is matched with `search @@ phraseto_tsquery('simple', …)`, which means whole words
  and phrases in order. The parts of paths and URLs are words too, so `"/api/orders"` also finds
  `GET /api/orders/105`. Use a wildcard (`time*`) for prefixes or substrings; wildcard text is
  matched with `ILIKE` on the message. In memory (pipelines, live tail), the same query matches
  word boundaries in the message.
- Queries are limited to 4,000 characters. An invalid query returns `400 Invalid query: <reason>`
  (for example `Unbalanced ")"`).

## Pipelines

A pipeline is a **filter** query plus an ordered list of **processors**. Every log runs through the
enabled pipelines in order. A pipeline only touches logs that match its filter (empty filter = all
logs), and a later pipeline sees the output of earlier ones. Example (the "Nginx & Apache access
logs" template in the UI):

```json
{
  "name": "Nginx access logs",
  "filter": "source:(nginx OR apache)",
  "processors": [
    { "type": "grok", "name": "Parse the access line", "rules": ["%{HTTP_ACCESS_COMBINED}", "%{HTTP_ACCESS_COMMON}"] },
    { "type": "date_remapper", "name": "Use the request time", "sources": ["date_access"] },
    { "type": "url_parser", "name": "Split the URL" },
    { "type": "user_agent_parser", "name": "Detect browser and OS" },
    {
      "type": "category",
      "name": "Categorize the response code",
      "target": "http.status_category",
      "rules": [
        { "query": "@http.status_code:>=500", "value": "error" },
        { "query": "@http.status_code:[400 TO 499]", "value": "warn" },
        { "query": "@http.status_code:[100 TO 399]", "value": "info" }
      ]
    },
    { "type": "status_remapper", "name": "Set the status", "sources": ["http.status_category"] }
  ]
}
```

The UI offers five templates: Nginx & Apache access logs, JSON application logs, logfmt /
key=value logs, sensitive data redaction, and noise reduction (sample debug logs, drop health
checks). Each template includes sample logs for the preview.

**Failure isolation.** Processors never stop a log from being stored.

- Each processor runs in a try/catch. A failure is counted in the pipeline's stats and recorded in
  the log's `_pipeline_errors` attribute (`"<pipeline> › <processor>: <error>"`, at most 10 per log).
  Processing then continues with the next processor.
- An invalid processor configuration that reaches the database (for example through an older
  version) fails on every log it sees. It does not affect the rest of the pipeline.
- A stored filter that no longer parses matches nothing, and the error appears in the stats.
- If reloading pipelines fails, the last good version keeps running.

**Caching.** Pipelines are compiled once per version: regular expressions, grok rules, queries and
expressions. The compiled set is cached in memory. Every create, update, delete or reorder bumps a
version counter, so changes apply to the next write in this process. Other nodes reload at least
every 30 s.

**Stats.** `GET /logs/pipelines` returns `stats: { processed, dropped, errors, lastError,
lastErrorAt }` per pipeline. The stats are counted since the process started, on this node.

**Throughput.** On a laptop, about 80,000 logs/s pass through three typical pipelines (nginx grok
with URL and user-agent parsing, JSON remapping, redaction), excluding the database insert.

**Preview.** `POST /logs/pipelines/preview` runs an unsaved pipeline against sample logs or recent
stored logs. It returns, per log, the field-level changes (`status`, `message`, `tags.team`,
`@http.status_code`…), whether the log was dropped, and any per-processor errors. The editor shows
this as a live before/after diff.

### Processor reference

All processors accept these options:

- `name`: display name.
- `enabled`: default `true`.
- `filter`: a search query; the processor only runs on matching logs.

Paths are attribute paths: `http.status_code` and `@http.status_code` are the same. Where noted,
`message` means the log message.

#### `grok`: parse text with named patterns

```json
{ "type": "grok", "source": "message", "rules": [
  "%{IPORHOST:network.client.ip} %{WORD:http.method} %{URIPATHPARAM:http.url} %{INT:http.status_code:int} %{NUMBER:duration:float}ms",
  "%{LOGLEVEL:level} %{GREEDYDATA:msg}"
] }
```

- `source`: the field to parse (default: the message).
- `rules`: up to 20 rules, tried in order. The first match wins.
- `patterns`: extra named patterns, usable as `%{NAME}`.
- `partial`: when `true`, a rule may match part of the value instead of all of it.

Rule syntax:

- A rule is a regular expression with `%{PATTERN}`, `%{PATTERN:attribute}` and
  `%{PATTERN:attribute:cast}` tokens.
- Casts: `int`/`integer`, `float`/`number`, `bool`/`boolean`, `json`, `string`.
- Plain named groups also extract: `(?<user__id>\d+)` sets `user.id` (`__` stands for `.`).
  Python-style `(?P<name>…)` is accepted too.
- Rules are anchored (`^…$`) unless `partial` is set. `.` matches newlines.
- Patterns may reference each other, up to 24 levels deep. An expanded rule may be at most 64 KB.

Built-in patterns:

| Group | Patterns |
| --- | --- |
| Text | `WORD`, `NOTSPACE`, `SPACE`, `DATA` (lazy), `GREEDYDATA`, `QS`/`QUOTEDSTRING`, `UUID`, `BOOL` |
| Numbers | `INT`, `POSINT`, `NUMBER`, `BASE16NUM` |
| Network | `IPV4`, `IPV6`, `IP`, `HOSTNAME`, `IPORHOST`, `HOSTPORT`, `MAC`, `EMAILADDRESS`, `USER`, `USERNAME` |
| Paths and URLs | `PATH`, `URIPROTO`, `URIHOST`, `URIPATH`, `URIPARAM`, `URIPATHPARAM`, `URI` |
| Dates and times | `MONTH`, `MONTHNUM`, `MONTHDAY`, `DAY`, `YEAR`, `HOUR`, `MINUTE`, `SECOND`, `TIME`, `ISO8601_TIMEZONE`, `TIMESTAMP_ISO8601`, `DATE_US`, `DATE_EU`, `DATE`, `DATESTAMP`, `HTTPDATE`, `SYSLOGTIMESTAMP` |
| Levels | `LOGLEVEL` (trace … emergency, any common casing) |
| Access logs | `HTTP_ACCESS_COMMON`, `HTTP_ACCESS_COMBINED` (aliases `COMMONAPACHELOG`, `COMBINEDAPACHELOG`) |

The access-log patterns extract `network.client.ip`, `http.ident`, `http.auth`, `date_access`,
`http.method`, `http.url`, `http.version`, `http.status_code` (int) and `network.bytes_written`
(int). The combined format adds `http.referer` and `http.useragent`.

#### `regex`: named groups to attributes

```json
{ "type": "regex", "pattern": "user=(?<usr__id>\\d+) plan=(?<usr__plan>\\w+)", "caseInsensitive": false, "target": "" }
```

- Named groups become attributes; `__` stands for `.` (`usr__id` → `usr.id`).
- `target`: optional prefix for the extracted attributes.
- `source`: default the message.

#### `json`: parse JSON text

```json
{ "type": "json", "source": "payload", "target": "payload_parsed", "override": true }
```

- Parses a JSON string from `source` (default: the message).
- Without a `target`, the keys of the object are merged into the attribute root. With a `target`,
  the parsed value (object or array) is stored there.
- `override` (default `true`): replace existing attributes.

#### `kv`: key=value pairs (logfmt)

```json
{ "type": "kv", "kvSeparator": "=", "pairSeparator": "", "quotes": "\"'", "convertNumbers": true, "target": "" }
```

- `level=warn msg="slow query" duration_ms=1834` becomes `level`, `msg` and `duration_ms` (number).
- `pairSeparator` defaults to whitespace. Set it, for example to `&` or `;`, for delimited formats.
- `quotes`: characters that wrap quoted values (default `"'`).
- Unquoted values lose a trailing `,` or `;`.
- At most 200 pairs per log. Keys must match `^[A-Za-z_@][\w.@-]{0,99}$`.

#### `remap`: move, copy or retype

```json
{ "type": "remap", "sources": ["usr.id", "user_id"], "target": "user.id", "preserveSource": false, "overrideOnConflict": false, "targetFormat": "integer" }
```

- Moves the first present source to `target`.
- `sourceType` / `targetType`: `attribute` (default) or `tag`, so attributes can become tags and back.
- `preserveSource`: copy instead of move.
- `overrideOnConflict`: replace an existing target.
- `targetFormat`: `auto`, `string`, `integer` or `double`. A value that cannot be converted is left
  alone.

#### Reserved-field remappers

| Type | Sets | Accepts |
| --- | --- | --- |
| `status_remapper` | `status` | Level names, syslog 0–7, OTel 8–24, pino 10–60 |
| `service_remapper` | `service` | Any string or number |
| `message_remapper` | `message` | Any value (objects are stringified); the attribute is kept |
| `date_remapper` | `timestamp` | `format: auto \| epoch_s \| epoch_ms \| epoch_us \| epoch_ns` |
| `trace_id_remapper` | `trace_id` (`sources`) and `span_id` (`spanSources`) | Hex, UUID or Datadog decimal ids |

Each remapper takes `sources`: candidate attribute paths, tried in order. The first usable value wins.

```json
{ "type": "date_remapper", "sources": ["timestamp", "time", "ts"], "format": "auto" }
```

`auto` dates accept:

- Epoch numbers. The unit comes from the magnitude: below 10¹¹ seconds, below 10¹⁴ milliseconds,
  below 10¹⁷ microseconds, otherwise nanoseconds.
- ISO 8601. A value without an offset is treated as UTC.
- Access-log dates (`10/Oct/2024:13:55:36 +0000`).
- Syslog dates without a year (`Oct 10 13:55:36`). These are assumed to be within the past year.
- Anything `Date.parse` understands (RFC 2822, HTTP dates).

Dates outside 1971–2200 are ignored.

#### `category`: first matching rule wins

```json
{ "type": "category", "target": "http.status_category", "rules": [
  { "query": "@http.status_code:>=500", "value": "error" },
  { "query": "*", "value": "ok" }
] }
```

An empty or `*` query matches every log.

#### `string_builder`

```json
{ "type": "string_builder", "target": "http.route", "template": "%{@http.method} %{@http.url_details.path}", "replaceMissing": false }
```

- References: `%{@attribute}`, `%{service}` (any reserved field), `%{tags.team}` or `%{team}`.
- A missing reference skips the log unless `replaceMissing` is set; then it becomes `""`.

#### `arithmetic`

```json
{ "type": "arithmetic", "target": "duration_ms", "expression": "round(@duration_ns / 1000000, 2)", "replaceMissing": false }
```

- Operators: `+ - * / %`, unary minus and parentheses.
- Functions: `abs`, `round(x[, digits])`, `ceil`, `floor`, `sqrt`, `min`, `max`.
- Numbers and attributes; numeric strings count as numbers.
- A missing attribute skips the log, or counts as 0 with `replaceMissing`.
- Division by zero and other non-finite results skip the log.
- The evaluator is Opsvorn's own small parser; nothing is passed to `eval`.

#### `lookup`

```json
{ "type": "lookup", "source": "http.status_code", "target": "http.status_text", "table": { "404": "Not Found", "502": "Bad Gateway" }, "defaultValue": "Other", "caseInsensitive": false }
```

Maps a scalar value through a static table (up to 10,000 entries).

#### `url_parser`

- `source` (default `http.url`) → `target` (default `http.url_details`).
- Produces `{ scheme, host, port, path, queryString: { key: value | [values] }, fragment }`.
- Relative URLs (`/api/cart?id=7`) produce only `path`, `queryString` and `fragment`.

#### `user_agent_parser`

- `source` (default `http.useragent`) → `target` (default `http.useragent_details`).
- Produces `{ browser: { family, version }, os: { family, version }, device: { family, category } }`.
- `category` is one of `desktop`, `mobile`, `tablet`, `bot`, `other`.
- Recognized browsers: Edge, Opera, Samsung Internet, Yandex, Vivaldi, UC Browser, Firefox,
  Chrome (desktop, Android, iOS), Safari (desktop, mobile) and IE.
- Common bots and crawlers are reported as `Spider`.
- OS families include Windows, macOS, iOS, Android, Chrome OS, Linux, Ubuntu and FreeBSD.
- Opsvorn's own heuristics; no database is needed.

#### `exclusion`: drop or sample

```json
{ "type": "exclusion", "query": "status:debug", "rate": 0.1 }
```

- Drops logs that match `query` (default: every log that reaches the processor).
- `rate` is the fraction **kept** (0 = drop all).
- Sampling is deterministic: a hash of the trace id, so a trace keeps all or none of its logs. If
  there is no trace id, the hash covers timestamp + service + host + the first 512 characters of
  the message.
- A dropped log stops all further processing and is counted as accepted.

#### `redact`

```json
{ "type": "redact", "presets": ["email", "credit_card", "bearer_token", "api_key", "jwt"], "patterns": ["acct-\\d{6}"], "replacement": "[REDACTED]", "sources": [] }
```

| Preset | Redacts |
| --- | --- |
| `email` | Email addresses |
| `credit_card` | 13–19 digit card numbers (spaces/dashes allowed) that pass the Luhn check |
| `ipv4` | IPv4 addresses |
| `bearer_token` | The credential after `Bearer`, `Basic`, `Token`, `Digest` |
| `jwt` | JSON Web Tokens |
| `api_key` | See below |

The `api_key` preset redacts:

- The value in `api_key=…`, `password: …`, `token=…` and similar text.
- Well-known key formats: AWS access keys, GitHub tokens, Slack tokens, Stripe keys, `sk-…` keys
  and Google API keys.
- The value of any attribute whose **key** is sensitive (`password`, `token`, `authorization`,
  `cookie`, `client_secret`, …), anywhere in the attributes, strings and numbers alike.

Other options:

- `patterns`: up to 20 extra regular expressions. A pattern that matches empty text is rejected.
- `sources`: without it, the processor covers the message and every string attribute (deeply).
  With it, only the listed paths and/or `message`.

#### `add_tag` / `set_attribute`

```json
{ "type": "add_tag", "tags": { "team": "payments" }, "override": false }
{ "type": "set_attribute", "attributes": { "billing.critical": true }, "override": false }
```

Static values (up to 100). Existing keys are kept unless `override` is set.

GeoIP enrichment is not available: it would need an IP database that Opsvorn does not ship.

## API reference

All endpoints are under `/api/v1`. Reads need the **viewer** role. Saved views need **responder**.
Pipeline writes and previews need **admin** and are written to the audit log. Times are epoch
milliseconds; `to` is exclusive. If `to <= from`, the API returns 400. Ranges longer than 31 days
are clamped to the most recent 31 days.

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| POST | `/logs/search` | viewer | Logs matching a query, keyset-paged |
| POST | `/logs/histogram` | viewer | Counts per time bucket split by status |
| POST | `/logs/facets` | viewer | Top values per field, numeric min/max |
| GET | `/logs/fields?from&to&query` | viewer | Discovered tags and attributes |
| POST | `/logs/patterns` | viewer | Logs grouped by pattern |
| POST | `/logs/aggregate` | viewer | Timeseries / top list / table analytics |
| GET | `/logs/tail?query=` | viewer | Live tail (server-sent events) |
| GET | `/logs/:id` | viewer | One log |
| GET | `/logs/:id/context?before=20&after=20` | viewer | Surrounding logs |
| GET | `/logs/pipelines`, `/logs/pipelines/:id` | viewer | Pipelines with stats |
| POST | `/logs/pipelines` | admin | Create (appended last) → 201 |
| PATCH | `/logs/pipelines/:id` | admin | Update name, filter, enabled, processors |
| DELETE | `/logs/pipelines/:id` | admin | Delete → 204 |
| POST | `/logs/pipelines/reorder` | admin | `{ ids }`: listed pipelines first, in order |
| POST | `/logs/pipelines/preview` | admin | Dry-run an unsaved pipeline |
| GET | `/logs/views` | viewer | Saved views |
| POST / PATCH / DELETE | `/logs/views`, `/logs/views/:id` | responder | Manage saved views |

### `POST /logs/search`

```json
{ "query": "service:checkout status:error @http.status_code:>=500", "from": 1796947200000, "to": 1797033600000, "limit": 100, "sort": "desc" }
```

```json
{
  "logs": [
    {
      "id": "48211",
      "timestamp": "2026-12-11T09:12:44.120Z",
      "status": "error",
      "service": "checkout",
      "host": "checkout-7d9f8",
      "source": "python",
      "env": "prod",
      "message": "payment provider timed out after 3000 ms",
      "attributes": { "http": { "status_code": 504, "method": "POST" }, "duration": 3004 },
      "tags": { "team": "payments" },
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "spanId": "00f067aa0ba902b7",
      "fingerprint": "9f3c2a7d1e0b4c55"
    }
  ],
  "nextCursor": "WzAsMTc5Njk4MDM2NDEyMCwiNDgyMTEiXQ"
}
```

- `limit`: default 100, max 1,000.
- `sort`: `desc` (newest first, the default) or `asc`.
- To get the next page, send `nextCursor` back as `cursor` with the same query, range and sort.
- Paging is keyset-based on `(timestamp, id)`. Pages are stable while new logs arrive and never skip
  or repeat logs with equal timestamps.
- A cursor from a search with the other sort order returns 400.
- For a full-text query over a long range, the newest (or oldest) 15 minutes, or 1/16 of the range
  if larger, are read in time order first. The remainder is read with the GIN index driving the
  scan. This keeps rare words fast without slowing down common ones.

### `POST /logs/histogram`

Request: `{ query?, from, to, step? }`.

- `step` is rounded up to whole seconds and raised so there are at most 300 buckets. Without it,
  Opsvorn picks a "nice" step (1 s … 1 day) aiming for about 100 buckets.
- Buckets are aligned to the epoch.

Response: `{ from, to, step, total, series: [{ status, points: [[ms, count]] }] }`. There is one
series per status present, most severe first. Every bucket is present (zero-filled).

### `POST /logs/facets`

Request: `{ query?, from, to, facets?: string[], limit? }`.

- Facets: `status`, `service`, `host`, `source`, `env`, plus up to 30 requested tags or `@attributes`.
- `limit`: values per facet, default 10, max 50.

Response: `{ facets: [{ field, values: [{ value, count }], distinct, present, numeric: { min, max } | null }], total, sampled, sampleFrom }`.

- Counts cover the most recent 50,000 matching logs. When there are more, `sampled` is `true` and
  `sampleFrom` is the oldest counted timestamp.
- `numeric` is set when every value of the field is a number. The UI then shows a min/max range
  filter.

### `GET /logs/fields?from=&to=&query=`

Returns `{ fields: [{ field, kind: reserved | tag | attribute, types, frequency, examples }],
sampleSize }`. The fields come from the most recent 2,000 matching logs, at most 500 of them, sorted
by kind and then frequency. The UI uses this for "add facet", "add column" and the analytics field
pickers.

### `POST /logs/patterns`

Request: `{ query?, from, to, limit? }`. `limit`: default 50, max 200.

Response: `{ patterns: [{ fingerprint, template, sample, sampleId, count, statuses, services,
firstSeen, lastSeen, sparkline }], total, sampled, sampleFrom, step, from, to }`.

- Patterns are computed over the most recent 100,000 matching logs.
- `sparkline` has 24 buckets.
- To see a pattern's logs, search `fingerprint:<fingerprint>`.

### `POST /logs/aggregate`

Request: `{ query?, from, to, step?, groupBy?: string[] (≤ 3), measure?: { agg, field? }, limit? }`.
This is `aggregateLogs` over HTTP (see [below](#using-logs-from-other-features)).

```json
{ "query": "service:checkout", "from": 1796947200000, "to": 1797033600000, "step": 300000,
  "groupBy": ["@http.method"], "measure": { "agg": "p95", "field": "@duration" }, "limit": 10 }
```

Response: `{ series: [{ group: { "@http.method": "POST" }, points: [[ms, value | null]], value }],
step, total }`.

### `GET /logs/:id` and `GET /logs/:id/context`

`/logs/:id` returns one `LogEntry` (404 if unknown).

`/logs/:id/context` returns `{ log, before, after, by }`.

- The surrounding logs come from the same host, or the same service when there is no host. Logs
  with neither use all logs (`by: host | service | all`).
- Logs are ordered by `(timestamp, id)` and returned oldest first.
- `before` and `after` default to 20, max 200.

### Pipelines

`POST /logs/pipelines` takes `{ name, filter?, enabled?, processors? }`. `PATCH` takes any subset.

- Processors are validated with a zod discriminated union. Each processor is also test-compiled
  (regexes, grok rules, queries, expressions), so configuration errors are reported as 400 with the
  processor's position.
- Limits: 50 processors per pipeline, 20 grok rules, 10,000 lookup entries, 20 redact patterns,
  100 tags or attributes in `add_tag`/`set_attribute`, and 4,000 characters per query.

`POST /logs/pipelines/preview`:

```json
{ "pipeline": { "filter": "source:nginx", "processors": [{ "type": "grok", "rules": ["%{HTTP_ACCESS_COMBINED}"] }] },
  "logs": [{ "message": "203.0.113.42 - - [11/Dec/2026:09:12:44 +0000] \"GET /api/cart HTTP/1.1\" 502 157 \"-\" \"curl/8.4.0\"", "source": "nginx" }] }
```

- Send up to 50 `logs` (only `message` is required), or omit them to use the most recent stored
  logs that match `query` (default: the pipeline filter). The default range is the last day;
  `limit` defaults to 10, max 50.
- Each result has `{ input, output | null, matched, dropped, changes: [{ field, before, after }],
  errors: [{ processor, name, error }] }`.
- The preview only checks the shape of the request. Semantic errors such as a bad regex show up per
  log in `errors`, so a half-written pipeline can still be previewed.

### Saved views

`{ name, query, columns: string[], timeRange: "1h" | null }`. `GET` lists all views with the
creator's name. Create, update and delete need the responder role and are audited.

## Live tail

```
GET /api/v1/logs/tail?query=service:checkout%20status:error
Accept: text/event-stream
```

```
retry: 3000

event: ready
data: {"query":"service:checkout status:error"}

event: logs
data: {"logs":[{"id":"48212","timestamp":"…","status":"error", …}]}

event: dropped
data: {"count":340}

: ping
```

- The stream needs a viewer session. The browser's cookie works with `EventSource`.
- An invalid query returns an ordinary 400 before the stream starts.
- Logs are pushed from `writeLogs` through an in-process hub, matched in memory with the same
  search semantics and flushed every 500 ms in time order.
- Each connection receives at most 200 logs/s. Beyond that, the newest logs win and a `dropped`
  event reports how many matching logs were skipped.
- On Postgres, each stream also polls the database every 2 s for rows newer than the last id seen
  (at most 200 per poll), so logs written by other nodes appear too. Duplicates are filtered by id.
- A `: ping` comment every 15 s keeps proxies from closing the connection. `X-Accel-Buffering: no`
  disables nginx buffering.
- Streams end when the client disconnects or the server shuts down.

## Web UI

| Route | View |
| --- | --- |
| `/logs` | Log Explorer |
| `/logs/patterns` | Patterns |
| `/logs/analytics` | Analytics |
| `/logs/pipelines` | Pipeline list |
| `/logs/pipelines/new`, `/logs/pipelines/:id` | Pipeline editor with live preview |

URL parameters (links from other features can use them):

| Param | Meaning |
| --- | --- |
| `q` | Search query, e.g. `/logs?q=trace_id%3A4bf92f3577b34da6a3ce929d0e0e4736` |
| `t` | Relative range (`15m`, `1h`, `1d`…), or `from` / `to` in epoch ms |
| `live=1` | Start in live tail |
| `log=<id>` | Open the detail drawer for a log |
| `agg`, `field`, `by`, `viz`, `limit` | Analytics measure, grouping and visualization |
| `template` | Pipeline editor template: `nginx`, `json`, `logfmt`, `redact`, `drop_debug` |

**Explorer**

- The search bar shows syntax examples. The facet, column and analytics pickers suggest fields
  discovered by `/logs/fields`.
- The status-stacked histogram zooms the time range when you click or drag.
- Facet sidebar:
  - Each value can be included or excluded, and "only" selects a single value.
  - A facet with an active selection is counted without its own filter, so multi-select works.
  - Numeric facets get a min/max range filter.
  - You can add facets from discovered fields.
- The log list:
  - Infinite scroll with the search cursor.
  - Status color bar and highlighted search terms.
  - Optional extra columns and line wrapping.
- The detail drawer:
  - Shows the message and attributes and tags as a JSON tree. Every key has filter / exclude /
    add column / copy actions.
  - Links to "View in context", "View trace" (`/apm/traces/<traceId>?span=<spanId>`) and
    "Similar" (same pattern).
  - Keyboard navigation with `j`/`k` or the arrow keys.
- Live tail mode shows the rate. It pauses while the pointer is over the list or a log is open.
- Saved views store the query, extra columns and time range.

Columns, wrapping and added facets are remembered in `localStorage` (`opsvorn.logs.*`).

## Using logs from other features

Dashboards and log monitors should call these functions instead of querying the table:

```ts
import { aggregateLogs, aggregateLogsTotal } from './telemetry/logs/aggregate';

aggregateLogs(ctx, {
  query?: string | null,          // '' or '*' = every log
  from: number, to: number,       // epoch ms, [from, to)
  step?: number | null,           // bucket ms; omit for one point per group over the whole range
  groupBy?: string[],             // ≤ 3: reserved fields, tags or @attributes
  measure?: { agg: 'count' | 'cardinality' | 'sum' | 'avg' | 'min' | 'max' | 'p50' | 'p75' | 'p90' | 'p95' | 'p99', field?: string },
  limit?: number,                 // top groups, default 10, max 100
}): Promise<{
  series: { group: Record<string, string>; points: [number, number | null][]; value: number | null }[];
  step: number | null;
  total: number | null;           // the measure over every matching log (all groups)
}>

aggregateLogsTotal(ctx, { query, from, to, measure }): Promise<number | null>
// e.g. a log monitor: "count of status:error service:checkout over the last 5 minutes"
```

Semantics:

- Groups are the top `limit` by the measure's value, descending (nulls last). A log without the
  grouped field falls into the group `"(none)"`.
- `count` without a field counts logs. Every other measure needs `field`, and only logs that have
  the field take part, so groups without any value are left out.
- `sum`, `avg`, `min`, `max` and the percentiles use numeric values. Numeric strings count as
  numbers; other values are ignored. `cardinality` counts distinct values.
- With a `step`, `count`, `cardinality` and `sum` are 0 in empty buckets. The other measures are
  `null` in empty buckets. Steps follow the histogram rules: whole seconds, at most 300 buckets,
  aligned to the epoch.
- Without a `step`, each series has a single point at `from`. Use this for top lists and query
  values.
- Invalid queries or fields throw an HTTP 400 error (`badRequest`).

Other exports:

- `telemetry/logs/store.ts`: `writeLogs`, `pruneLogs(ctx, now?, { batchSize?, budgetMs? })`, and
  `maintainLogs(ctx, now?)` (the hourly PGlite vacuum).
- `telemetry/logs/query.ts`: `searchLogs`, `logHistogram`, `logFacets`, `logFields`, `logPatterns`,
  `getLog`, `logContext`. These match the endpoints above.
- `telemetry/logs/runtime.ts`: `logsRuntime`, the retention and maintenance loop.
- `telemetry/logs/search.ts`: `LOG_SEARCH_SQL` and `LOG_SEARCH_MATCH`, the search schemas for SQL
  and in-memory matching.

## Limits

| Limit | Value |
| --- | --- |
| Message | 64 KB (longer messages are truncated, `_truncated: ["message"]`) |
| Attributes | 64 KB of JSON, 16 levels, 1,000 array items, 16 KB strings, 256-character keys |
| Tags | 100 per log |
| Names (service, host, source, env) | 255 characters |
| Future timestamps | More than 10 minutes ahead → the intake time |
| Old timestamps | Older than the retention → rejected |
| Query length | 4,000 characters |
| Query range | 31 days (clamped to the most recent part) |
| Search page | 100 by default, 1,000 max |
| Histogram / aggregate buckets | 300 |
| Facet sample | Most recent 50,000 matching logs |
| Pattern sample | Most recent 100,000 matching logs |
| Field discovery sample | Most recent 2,000 matching logs |
| Aggregate | 3 group-by fields, 100 groups |
| Live tail | 200 logs/s per connection |
| Pipelines | 50 processors, 20 grok rules, 10,000 lookup entries, 20 redact patterns |

## Performance

Measured on an Apple Silicon laptop that was also running other workloads, so expect ±30% noise.
The data was synthetic logs spread evenly over 24 hours, with:

- six services and four message shapes (HTTP request lines, short messages with user ids and IPs,
  job completions, upstream retries);
- nested attributes (`@http.status_code`, `@http.method`, `@duration`, `@user.id`) and two tags;
- trace ids on 30% of logs.

Ingest called `writeLogs` in batches of 5,000 with no pipelines. Queries ran after
`VACUUM ANALYZE`. Autovacuum keeps Postgres in that state, and Opsvorn vacuums PGlite hourly. Times
are the mean of three warm runs. Postgres was version 14 with the default Homebrew configuration
(128 MB `shared_buffers`).

| Operation | PGlite, 100k logs | Postgres 14, 1M logs |
| --- | --- | --- |
| Ingest (`writeLogs`) | 6,000–10,000 logs/s | 3,800–4,300 logs/s |
| Search, newest 100 (all / next page / ascending) | 2–3 ms | 1–2 ms |
| Search `service:checkout status:error` | 2 ms | 1 ms |
| Search free text / phrase / rare word | 4 / 5 / 1 ms | 1 / 8 / 1 ms |
| Search `team:payments -env:prod` | 32 ms | 5 ms |
| Search `trace_id:…` | 0.5 ms | 0.4 ms |
| Histogram, 24 h (all / `service:web` / free text) | 35 / 8 / 7 ms | 206 / 34 / 184 ms |
| Facets, 24 h (sampled) | 191 ms | 146 ms |
| Fields | 31 ms | 26 ms |
| Patterns, 24 h (sampled) | 289 ms | 169 ms |
| Aggregate count by service, 10 min buckets | 87 ms | 345 ms |
| Aggregate p95 `@duration` by service | 324 ms | 2.2 s |
| Aggregate cardinality of `@user.id` by service and status | 395 ms | 1.6 s |

Pipelines alone process about 80,000 logs/s on one core with three typical pipelines.

Aggregates over the whole range read every matching row. On large tables, narrow the time range or
the query for interactive analytics.

## Known limitations

- **Regex cost.** Pipeline regexes and grok rules are written by admins and run with JavaScript's
  backtracking engine. A pathological pattern can slow down intake. Use the preview to check rules
  on real logs.
- **Sampling.** Facets, patterns and field discovery use the most recent matching logs, as the
  responses say. Histograms, search and analytics are exact.
- **Pipelines run at intake only.** Changing a pipeline does not reprocess stored logs. For the same
  reason, previewing against stored logs shows "unchanged" when the pipeline already ran on them.
  Paste raw samples instead.
- **Per-node state.** Pipeline stats are counted per process. In multi-node setups the live tail
  relies on the Postgres poll (2 s) for logs written by other nodes. The embedded PGlite database is
  single-node.
- **Full-text positions.** Postgres caps `tsvector` positions at 16,383. In very long messages,
  phrase matches beyond that point may be missed (word matches still work).
- **No duration units** in log queries: `@duration:>500` compares raw numbers.
- **No GeoIP** processor (no IP database is bundled).
