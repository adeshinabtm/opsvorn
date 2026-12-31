# Observability pipelines, archives and the Sensitive Data Scanner

Opsvorn decides what happens to every log and span **before it is stored**. In one place you can:

- find and redact secrets and personal data (the **Sensitive Data Scanner**);
- drop, sample, deduplicate, throttle or reshape events (**ingest pipelines**);
- cap daily volume per service, source, host or environment (**quotas**);
- copy logs to cheap long-term storage (**archives** on local disk or S3) and load them back
  later (**rehydration**);
- forward logs and spans to Splunk, Elasticsearch, Datadog, syslog, OTLP or any HTTP endpoint
  (**forwarding**).

This is the Datadog Observability Pipelines, Logs Archives/Rehydration and Sensitive Data Scanner
feature set. It runs inside the Opsvorn server, so you don't deploy a separate worker.

**Ingest pipelines vs log pipelines.** The logs pillar also has *log pipelines* (grok parsing,
remappers, lookups and so on; see [Logs](logs.md#pipelines)). They answer "what does this log
mean?". Ingest pipelines answer "should we keep this event, and what may we keep of it?". Ingest
pipelines run first, at the ingest edge, for logs and spans alike. Log pipelines then parse
whatever was kept.

| Piece | Where |
| --- | --- |
| Ingest stage (`applyPipelines`), called at the top of `writeLogs` and `writeSpans` | `apps/server/src/telemetry/pipelines/apply.ts` |
| Config cache, compiled pipelines and rules | `telemetry/pipelines/config.ts`, `state.ts`, `fields.ts` |
| Processors, generated metrics | `telemetry/pipelines/processors.ts`, `genmetrics.ts` |
| Sensitive Data Scanner, findings | `telemetry/pipelines/sds.ts`, `findings.ts` |
| Quotas | `telemetry/pipelines/quotas.ts` |
| Destinations (queue, batching, retry, encoders, transports) | `telemetry/pipelines/destinations/*` |
| Archives (writer, local and S3 stores, SigV4 signer) | `telemetry/pipelines/archives/*` |
| Rehydration | `telemetry/pipelines/rehydrate.ts` |
| Tester (dry run on samples or stored events) | `telemetry/pipelines/tester.ts` |
| Counters (`pipelines.*` metrics) and background loops | `telemetry/pipelines/stats.ts`, `runtime.ts` |
| HTTP API (`/api/v1/pipelines/*`, `/api/v1/sensitive-data/*`) | `apps/server/src/api/pipelines.ts` |
| Types and the rule library, shared with the web UI (`@shared/pipelines`) | `apps/server/src/shared/pipelines.ts` |
| Web UI (`/pipelines/*`, `/sensitive-data/*`) | `apps/web/src/pages/pipelines/`, `apps/web/src/pages/sensitive-data/` |
| Tables | `ingest_pipelines`, `ingest_pipeline_versions`, `ingest_quotas`, `ingest_quota_usage`, `sds_rules`, `sds_findings`, `pipeline_destinations`, `pipeline_archive_files`, `log_rehydrations` |

## The ingest path

Every batch that reaches `writeLogs` or `writeSpans` goes through four stages, in this order:

```mermaid
flowchart LR
  In[Intake<br>OTLP · Datadog · Loki · HTTP…] --> SDS[1. Sensitive Data Scanner<br>redact · mask · hash · tag]
  SDS --> P[2. Ingest pipelines<br>in order]
  P --> Q[3. Daily quotas]
  Q --> Store[(Log / span store)]
  Q --> D[4. Destinations<br>archives · forwarders]
  P -. dropped, if includeDropped .-> D
  Q -. dropped, if includeDropped .-> D
```

1. **Scanner.** The enabled rules run first, so nothing later (pipelines, destinations, the
   store) ever sees a redacted value.
2. **Pipelines.** These run in list order. A pipeline whose filter matches runs its processors in
   order. When a processor drops the event, the chain stops.
3. **Quotas.** Every enabled quota whose query matches counts the event. The first quota over its
   limit may drop it.
4. **Destinations.** They receive the final event, the one that is stored. A destination with
   `includeDropped` also receives the events that stages 2 and 3 dropped, marked with
   `dropped_by` (`"<pipeline>: <processor>"` or `"quota: <name>"`). That lets you archive
   everything while indexing only a part of it.

When nothing is configured for a signal, the stage costs one cached lookup. Processing **fails
open**: when a stage throws for an event, the error is counted in `pipelines.errors{stage}` and the
event continues to storage rather than being lost. (So a scanner error lets that event through
unscanned; watch `pipelines.errors{stage:sds}`.)

Dropped events count as accepted, so senders don't retry them. Spans that pipelines or quotas drop
are not stored, but they still feed the trace metrics (request, error and latency), so APM
dashboards and monitors keep seeing 100 % of traffic while you store a sample.

## Sensitive Data Scanner

UI: **Sensitive data** (`/sensitive-data`), with four tabs:

- **Rules**: the ordered list, with findings over the last 24 hours.
- **Library**: ready-made patterns.
- **Scanner**: try the saved rules on any text.
- **Findings**: findings by rule, service and field over time.

### Rules

A rule finds values with a **library pattern** or a **custom regular expression** (JavaScript
syntax, at most 1000 characters). A leading flag group such as `(?i)` (flags `i`, `m`, `s`, `u`)
is accepted. Saving a custom pattern is refused when it matches the empty string, nests
quantifiers (`(a+)+`), or backtracks heavily on a set of adversarial inputs, so one rule can't
stall ingestion.

| Setting | Default | Meaning |
| --- | --- | --- |
| `libraryId` / `pattern` | | A library pattern id, or your own regex. |
| `keywords`, `proximity` | `[]`, 40 | A match counts only when one of the keywords (case-insensitive, at most 20) ends within `proximity` characters (1–200) before it. The AWS secret access key pattern, which would otherwise match any 40-character string, brings its own keywords (`aws_secret`, `secret_access_key`…). |
| `signals` | logs and spans | Which signals the rule scans. |
| `scope` | every event | A search query; only events that match are scanned (`service:(checkout OR payments) env:prod`). |
| `targets` | message, all attributes, tags | Logs: the message, attributes (`all`, specific `paths`, or `none`) and tag values. Spans: "message" means the resource and status message; attribute settings apply to span, resource and event attributes. |
| `action` | the library default, else `redact` | `redact` replaces the match with `replacement` (default `[REDACTED]`, or the library's, such as `[REDACTED_SSN]`). `mask` keeps the last `maskKeep` characters (0–32, default 4) and masks the other letters and digits, keeping separators: `****-****-****-1111`. `hash` writes `sha256:` plus the first 16 hex digits of an HMAC-SHA256 keyed from the server secret, so equal values stay correlatable without being readable or guessable offline. `tag` leaves the value as it is. |

Every event with a finding is tagged `sensitive_data:<rule-slug>`. This is a tag on logs and an
attribute on spans. With several rules, the slugs are comma-separated and sorted
(`sensitive_data:credit-card-number,email-address`). Search them in the Logs explorer:
`sensitive_data:*` finds every event with a finding. The rule's **Matched logs** link finds one rule,
including events where other rules matched too.

**Order and overlaps.** Rules run in list order (**Move up** / **Move down** on the Rules tab, or
`POST /sensitive-data/rules/reorder`). Within one value, overlapping matches are resolved this way:
the match that starts first wins, then the longer one, then the rule higher in the list. Each
character is replaced at most once. A rule reports at most 500 matches per value.

**Findings** are counted per hour, rule, service, signal and field (`message`, `@user.email`,
`tags.env`, `resource`, `status_message`, `resource.@…`, `events.@…`). The hour is the event's own,
so late and backfilled events count when they happened. The matched value itself is never stored.
Findings are kept for 30 days.

### Library

| Category | Patterns (default action) |
| --- | --- |
| Payment | Credit card number, with a Luhn check and an issuer prefix check (mask) · IBAN, with the mod-97 check (mask) |
| Personal | US Social Security number, excluding invalid area, group and serial numbers (redact) · Email address (hash) · Phone number (mask) |
| Network | IPv4 address (hash) · IPv6 address (hash) |
| Credentials | AWS access key ID · AWS secret access key (needs a keyword nearby) · GitHub token · Slack token · Slack webhook URL · Stripe secret key · JSON Web Token · HTTP bearer token (the token after `Bearer`) · Google API key · Private key block · Password in URL (the password of `user:password@host`) (all redact) |

Each entry in the library tab shows an example with its match highlighted. **Add rule** opens the
editor prefilled (`/sensitive-data/rules/new?library=<id>`).

### Trying rules

- The rule editor has a **Try it** panel. It runs the draft on a sample as you type
  (`POST /sensitive-data/rules/test`, admins only) and shows what was found and what would be
  stored.
- The **Scanner** tab runs the saved rules (the enabled ones, or any you pick) on pasted text
  (`POST /sensitive-data/scan`). In both, the text is scanned as a log message: scope, signals and
  field settings are not applied.
- The pipeline tester (below) runs the scanner the way ingestion does.

## Ingest pipelines

UI: **Pipelines** (`/pipelines?tab=pipelines`). Templates such as `drop-debug`, `health-checks`,
`dedupe-errors`, `throttle`, `metrics`, `slim` and `spans` (`/pipelines/new?template=<key>`) start
you off.

A pipeline has:

- a **signal**: `logs` or `spans`;
- a **filter**: a search query, where empty means every event;
- an ordered list of **processors**, each with its own optional query.

The builder shows the pipeline as a flow (filter → each processor → kept), with what each step
matched and dropped in the last 24 hours. Drag pipelines on the list to reorder them.

| Processor | Settings (defaults) | What it does |
| --- | --- | --- |
| `exclusion` | `keepPercent` (0), `keepErrors` (false), `sampleBy` ('') | 0 drops matching events; 1–99 keeps that share; 100 keeps all, which is handy to pause a filter. Sampling is deterministic: by trace id when the event has one (so a sampled trace stays whole, including its logs), otherwise by `sampleBy`'s value or the event content. `keepErrors` always keeps error and critical logs and error spans. |
| `dedupe` | `fields` (empty: service, status and message for logs; service, name, resource and status for spans), `windowSeconds` (60) | Drops events identical on `fields` to one seen within the window. |
| `throttle` | `limit` (100), `windowSeconds` (60), `groupBy` (up to 5 fields) | Lets at most `limit` events per window through, per group, and drops the rest. |
| `add_fields` | `tags`, `attributes`, `override` (false) | Adds tags and attribute paths (`deploy.region`). On spans, tags are attributes. |
| `remove_fields` | `fields` | Deletes `@attribute.paths`, `tags.key` (or a bare tag name), and on logs `host`, `env`, `source`, `trace_id` or `span_id` (on spans `host`, `env`, `version`, `status_message`). |
| `rename_field` | `from`, `to`, `keepSource` (false), `override` (false) | Moves an attribute or tag. |
| `truncate` | `maxMessageLength` (2048) | Logs only. Caps the message length. |
| `generate_metrics` | `metric`, `measure` (`count`, `sum`, `distribution`), `field`, `groupBy` (up to 8) | Turns matching events into a metric, written every 10 s, before a later processor drops them. Use it to "count everything, keep 1%". |

Field names follow the search language: reserved fields (`service`, `status`, `host`…),
`@attribute.paths` and tag names. Spans also have `resource`, `name`, `kind`, `duration` (ms) and
`trace_id`.

**Versions.** Every saved change creates a new version, with an optional note
(`PATCH … {"note": "…"}`). The editor's **Version history** shows each version and restores any of
them (`POST /pipelines/:id/versions/:version/restore`). A restore is itself recorded as a new
version.

**Tester.** **Test** in the builder runs the draft on pasted events (a JSON array, or one event per
line, where plain lines are log messages), or on recent stored events that match a query. It runs
the enabled scanner rules first, as ingestion does. For each event, it shows every processor step
(matched, kept, dropped, changed), the field changes, the scanner findings and the metrics
`generate_metrics` would write. Nothing is stored and no counters or dedupe/throttle state move.
Stored events have already been through the pipelines, so paste raw samples to test drops.

## Quotas

UI: **Quotas** (`/pipelines?tab=quotas`, `&quota=<id>` opens one).

A quota counts **events** or **bytes** per UTC day (the size of the event's JSON). It applies to the
events of one signal that match its `query`, and is counted separately per `groupBy` value
(`none`, `service`, `source`, `host`, `env`). The limit applies to each group: "at most 5 M logs
per service per day" is one quota.

| At | What happens |
| --- | --- |
| `warnPercent` (default 80) | The quota's notification channels get a *degraded* notice, once per group and day. |
| 100 % | Channels get a *triggered* notice. If the quota has a paging service (`serviceId`), an alert opens on it and escalates like any other (`high`, or `warning` for alert-only quotas). The alert resolves at midnight UTC, or when the limit is raised or the quota is turned off. Further events are then handled by `action`: `drop` drops them, `sample` keeps `samplePercent` % of them, and `alert` keeps them all. |
| Midnight UTC | Usage resets. The quota page shows today's usage per group and 30 days of history. |

Each node counts locally and syncs with the database every 10 seconds. A cluster can therefore
overshoot a limit by what its nodes accept in one interval. A conditional update decides which
node sends the notice, so it goes out once. A quota tracks at most 1000 groups a day; later groups
share one `__other__` group. Notification channels are managed under [Notification channels](../notification-channels.md).

## Destinations: archives and forwarding

UI: **Archives & forwarding** (`/pipelines?tab=destinations`, `&destination=<id>` opens one).

Every destination has a `signal`, an optional `query` (only matching events are sent) and
`includeDropped`. Secret settings (`secrets`) are sealed at rest with the server secret, and
responses show them masked (`••••••••`). On update, a secret you leave out or send back masked is
kept, and `""` removes it. **Test** sends one synthetic event (or, for archives, writes and deletes
a probe file) and reports the result.

### Archives

| Type | Config | Notes |
| --- | --- | --- |
| `local` | `directory` (`logs`), `prefix` | Files under `<data dir>/archives/<directory>/`. With an in-memory data dir (tests, dev), files are kept in memory, at most 64 MB. |
| `s3` | `bucket`, `region` (`us-east-1`), `endpoint`, `forcePathStyle`, `storageClass`, `prefix`; secrets `accessKeyId`, `secretAccessKey`, `sessionToken` | AWS S3 or any S3-compatible store (MinIO, R2, Wasabi), signed with AWS Signature V4. A custom `endpoint` always uses path-style URLs. |

Files are gzip NDJSON, partitioned by date and hour of their oldest event:
`<prefix>/dt=20261214/hour=09/archive_093012.123.<random>.ndjson.gz`. Each line is one log:
`{"date","status","service","host","source","env","message","attributes","tags","trace_id","span_id"[,"dropped_by"]}`.
A file is written every `flushIntervalSeconds` (60) while events arrive, or earlier once it reaches
`maxFileBytes` (5 MB uncompressed). Every file is recorded in a manifest (time range, event count,
sizes), which the archive drawer lists and rehydration reads. Archives take logs only.

### Forwarders

| Type | Config | Secrets | Wire format |
| --- | --- | --- | --- |
| `http` | `url`, `method` (POST/PUT), `compression` (none/gzip) | `headers` | NDJSON, one event per line |
| `splunk_hec` | `url` (`/services/collector/event` is added unless the URL has a collector path), `index`, `sourcetype`, `source` | `token` | HEC event JSON |
| `elasticsearch` | `url`, `index` (`opsvorn-%Y.%m.%d`), `auth` (none/basic/api_key), `username`, `pipeline` | `password`, `apiKey` | `_bulk` with `create` actions; documents rejected with 429 are retried |
| `datadog` | `site`, or `url` to override, `compression` (gzip) | `apiKey` (`DD-API-KEY`) | Logs intake v2 JSON, at most 1000 events and 4.5 MB per request (logs only) |
| `syslog` | `host`, `port` (514), `protocol` (tcp/udp/tls), `framing` (octet/newline), `facility` (16), `appName`, `tlsVerify` | | RFC 5424 (logs only) |
| `otlp` | `endpoint`, `compression` | `headers` | OTLP/HTTP JSON to `/v1/logs` or `/v1/traces` |

Delivery settings shared by every forwarder:

- `batching`: `maxEvents` 500, `maxBytes` 1 MB, `maxWaitMs` 2000.
- `maxRetries`: 6, with exponential backoff and jitter. 4xx responses other than 408 and 429 are
  not retried.
- `buffer`: `maxEvents` 10 000 per node, and `whenFull`. `drop_newest` drops and counts new events
  while the buffer is full. `block` holds ingestion for up to 5 s for room, which is backpressure on
  the senders.

A batch that runs out of retries is counted as **dead letter**. The destination list shows events
sent, failed batches, dead-letter and dropped events, the queue, and the last error. Delivery is
at-least-once. On shutdown, the server spends up to 2 s delivering what is queued.

## Rehydration

UI: **Rehydration** (`/pipelines?tab=rehydration`; `&archive=<id>` starts one from that archive,
`&rehydration=<id>` opens one).

Pick an archive, a time range (at most 31 days), an optional query and an event cap (default
100 000, at most 2 000 000). **Estimate** reads the manifest and shows how many files and events
the range covers. Choose **Only dropped events** to load just what pipelines and quotas dropped
(archived with `includeDropped`): for example, last Tuesday's debug logs that were never indexed.

The leader runs jobs a few seconds at a time, at most 10 queued or running. It reads overlapping
files oldest first and loads the matching events into the log store, tagged `rehydrated:<job id>`
and `rehydrated_from:<archive name>`. Loaded events go through the log pipelines (parsing) but not
through the ingest stage again. **View logs** opens the Logs explorer on `rehydrated:<job id>` over
the job's range. Each file is loaded in one transaction together with the job's progress, so a
restart or cancel never loads a file twice.

Rehydrated logs keep their original timestamps and the log retention applies to them. They are
deleted when the job expires (`expiresInDays`, default 3, at most 30), when you delete the job, or
by the retention, whichever comes first. A range older than the retention is moved up to it (the
estimate says so). Events that would be deleted right away are counted as `tooOld` and not loaded.

## Visibility

The **Overview** tab (`/pipelines`) shows the whole path for a time range:

- received → scanner findings → pipeline drops → quota drops → indexed / archived and forwarded;
- a throughput chart;
- per-pipeline, per-destination, per-quota and per-rule tables;
- warnings, such as destinations failing, quotas exceeded or rules that no longer compile.

Every node writes its counters every 10 seconds as metrics, so you can chart and monitor them like
any other metric:

| Metric | Tags |
| --- | --- |
| `pipelines.events.received`, `pipelines.events.stored` | `signal` |
| `pipelines.events.dropped` | `signal`, `stage` (`pipeline` or `quota`) |
| `pipelines.sds.events` (events with a finding), `pipelines.events.redacted` (events a non-tag rule changed) | `signal` |
| `pipelines.sds.findings` | `signal`, `rule_id`, `rule` |
| `pipelines.pipeline.events_in`, `…events_out`, `…events_dropped` | `pipeline_id`, `pipeline`, `signal` |
| `pipelines.processor.matched`, `pipelines.processor.dropped` | `pipeline_id`, `processor_id`, `processor`, `type` |
| `pipelines.quota.dropped` | `quota_id`, `quota`, `signal` |
| `pipelines.destination.events` | `destination_id`, `destination`, `type`, `signal`, `outcome` (`sent`, `dead_letter`, `dropped`) |
| `pipelines.destination.bytes`, `pipelines.destination.failed_batches`, `pipelines.destination.queued` (gauge) | `destination_id`, `destination`, `type`, `signal` |
| `pipelines.errors` | `stage` |

These counters are dated by the events' own timestamps, not by when the events arrive: events from
the last 5 minutes count in the 10 seconds they happened and older ones in their minute. A backfill,
or an agent catching up after an outage, fills in the chart instead of showing up as a spike when it
arrives, and the chart lines up with the Logs and APM explorers. Events without a usable timestamp,
dated in the future or more than 30 days ago count when they arrive. Destination deliveries count
when they are sent, metrics from `generate_metrics` are dated when they are written, and quotas
count events against the day they arrive.

A monitor on `sum:pipelines.destination.events{outcome:dead_letter}.as_count()` pages you when a
forwarder starts losing data.

## HTTP API

All routes are under `/api/v1` and accept a session or a user API key
(`Authorization: Bearer $OPSVORN_TOKEN`).

- Reads need the viewer role.
- Rehydrations need the responder role.
- Every other change, and `POST /sensitive-data/rules/test`, needs admin.

Changes are written to the audit log.

| Method and path | What it does |
| --- | --- |
| `GET /pipelines/overview?from&to` | Totals, series and per-object counts for the Overview |
| `GET /pipelines` · `POST /pipelines` · `GET/PATCH/DELETE /pipelines/:id` | Ingest pipelines. `PATCH` takes `note` for the new version |
| `POST /pipelines/reorder` `{ids}` | Sets the pipeline order |
| `GET /pipelines/:id/versions` · `POST /pipelines/:id/versions/:version/restore` | Version history |
| `POST /pipelines/test` | Dry run: `{pipeline, events?}`, or `{pipeline, query, from, to, limit}` for stored events; `applyScanner` (true) |
| `GET /pipelines/samples?signal&query&from&to&limit` | Recent stored events, as tester input |
| `GET /pipelines/quotas` · `POST` · `GET/PATCH/DELETE /pipelines/quotas/:id` | Quotas with today's usage |
| `GET /pipelines/quotas/:id/history?days` | Daily usage (default 30 days, at most 90) |
| `GET /pipelines/destinations` · `POST` · `GET/PATCH/DELETE /pipelines/destinations/:id` | Archives and forwarders, with stats |
| `POST /pipelines/destinations/test` · `POST /pipelines/destinations/:id/test` | Tests a draft or a saved destination |
| `GET /pipelines/destinations/:id/files?limit&before` | An archive's manifest, newest first |
| `GET /pipelines/rehydrations` · `POST` · `GET/DELETE /pipelines/rehydrations/:id` | Rehydration jobs. `DELETE` purges loaded logs (202 while a large purge runs) |
| `POST /pipelines/rehydrations/estimate` `{destinationId, from, to}` | Files and events a range covers |
| `POST /pipelines/rehydrations/:id/cancel` | Stops a queued or running job |
| `GET /sensitive-data/library` | The pattern library |
| `GET /sensitive-data/rules` · `POST` · `GET/PATCH/DELETE /sensitive-data/rules/:id` | Scanner rules, with `findings24h` |
| `POST /sensitive-data/rules/reorder` `{ids}` | Sets the rule order |
| `POST /sensitive-data/rules/test` `{text, rule}` | Runs a draft rule on text |
| `POST /sensitive-data/scan` `{text, ruleIds?}` | Runs saved rules (default: the enabled ones) on text |
| `GET /sensitive-data/findings?from&to` | Findings by rule, service, field and signal, plus series (range up to 90 days) |

Validation errors return 400 with a message naming the part at fault (`Strip secrets: list at least
one field`, `Invalid regular expression: …`).

### Examples

Drop debug logs and keep 10 % of info logs from chatty services, always keeping errors:

```bash
curl -X POST https://opsvorn.example.com/api/v1/pipelines \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Cut noise", "signal": "logs", "filter": "env:prod",
       "processors": [
         {"type": "exclusion", "name": "Drop debug", "query": "status:debug", "keepPercent": 0},
         {"type": "exclusion", "name": "Sample info", "query": "status:info service:(search OR cache)",
          "keepPercent": 10, "keepErrors": true}]}'
```

Mask card numbers in the checkout and payments services:

```bash
curl -X POST https://opsvorn.example.com/api/v1/sensitive-data/rules \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Card numbers", "libraryId": "credit_card", "scope": "service:(checkout OR payments)",
       "action": "mask", "maskKeep": 4}'
```

A custom rule that hashes customer ids found near the word "customer":

```bash
curl -X POST https://opsvorn.example.com/api/v1/sensitive-data/rules \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Customer ids", "pattern": "\\bCUS-[0-9]{8}\\b", "keywords": ["customer"],
       "proximity": 30, "action": "hash"}'
```

Cap each service at 5 million logs a day, sample to 10 % beyond that, and page the platform team:

```bash
curl -X POST https://opsvorn.example.com/api/v1/pipelines/quotas \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Logs per service", "signal": "logs", "groupBy": "service", "unit": "events",
       "dailyLimit": 5000000, "warnPercent": 80, "action": "sample", "samplePercent": 10,
       "channelIds": ["<channel id>"], "serviceId": "<paging service id>"}'
```

Archive everything, including dropped events, to MinIO:

```bash
curl -X POST https://opsvorn.example.com/api/v1/pipelines/destinations \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Cold storage", "type": "s3", "signal": "logs", "includeDropped": true,
       "config": {"bucket": "opsvorn-archive", "endpoint": "http://minio.internal:9000", "prefix": "prod"},
       "secrets": {"accessKeyId": "AKIA…", "secretAccessKey": "…"}}'
```

Forward error logs to Splunk:

```bash
curl -X POST https://opsvorn.example.com/api/v1/pipelines/destinations \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Splunk errors", "type": "splunk_hec", "query": "status:(error OR critical)",
       "config": {"url": "https://splunk.example.com:8088", "index": "prod"},
       "secrets": {"token": "…"}}'
```

Load yesterday's dropped checkout logs back for three days:

```bash
curl -X POST https://opsvorn.example.com/api/v1/pipelines/rehydrations \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d "{\"destinationId\": \"<archive id>\", \"from\": $(( ($(date +%s) - 86400) * 1000 )),
       \"to\": $(( $(date +%s) * 1000 )), \"query\": \"service:checkout\", \"onlyDropped\": true,
       \"expiresInDays\": 3}"
```

Try the enabled rules on a line of text:

```bash
curl -X POST https://opsvorn.example.com/api/v1/sensitive-data/scan \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"text": "charged card 4111 1111 1111 1111"}'
# {"output": "charged card **** **** **** 1111",
#  "matches": [{"ruleId": "…", "ruleName": "Card numbers", "field": "message",
#               "start": 13, "end": 32, "outStart": 13, "outEnd": 32}], "tookMs": 0.2}
```

## Limits

| Limit | Value |
| --- | --- |
| Pipelines · processors per pipeline | 100 · 50 |
| Quotas · scanner rules · destinations | 200 · 200 · 50 |
| Regex length · keywords per rule · proximity | 1000 characters · 20 · 1–200 characters |
| Characters of each string the scanner reads | 65 536 (the rest of a longer value is not scanned) |
| Tester events | 100 |
| Rehydration range · events · expiry · active jobs | 31 days · 2 000 000 (default 100 000) · 30 days (default 3) · 10 |
| Findings range per request · findings kept | 90 days · 30 days |
| Quota usage kept | 90 days |
| Destination buffer per node | 100–1 000 000 events (default 10 000) |

## Known gaps

- **Counters are per node.** Processor state (dedupe windows, throttle counts) lives on each node,
  so a throttle of 100 per minute allows up to 100 per node. Quotas are cluster-wide but can
  overshoot by about 10 seconds of traffic per node. Byte sizes are JSON-size estimates.
- **Delivery is at-least-once.** A batch that times out after the receiver stored it is sent again.
- **Syslog** sends the message only, without attributes. UDP datagrams are cut at 8 KB.
- **Rehydration** is limited to the log retention window. Rehydrating logs that were also indexed
  live gives you two copies, told apart by the `rehydrated` tag. The estimate counts every event
  in overlapping files, not only those in the range or matching the query.
- **Scanner findings** count an event once per field it was found in, so `events` can exceed the
  number of distinct events. Renaming a rule changes its tag slug for new events only.
- **The scanner and rule playgrounds** scan text as a log message (scope, signals and field
  settings are ignored). The library examples in the UI are highlighted by the browser, without
  the Luhn and other validators.
- **Destinations have no SSRF guard.** Admins can point a forwarder at internal addresses, which is
  often the point (an internal collector).
- **Archive manifest pagination** pages by the files' oldest timestamp, so files sharing that exact
  millisecond at a page boundary can be skipped in the listing (not in rehydration).
- **The in-memory archive** (in-memory data dir only) keeps at most 64 MB.
