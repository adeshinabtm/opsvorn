# Splunk HTTP Event Collector

Opsvorn implements the Splunk HTTP Event Collector (HEC) API at `/services/collector`. Anything that can send to HEC can send to Opsvorn, including Fluent Bit, Vector, Logstash, the OpenTelemetry Collector's `splunk_hec` exporter and the Splunk logging libraries. To switch a sender to Opsvorn:

- use your Opsvorn URL as the HEC endpoint
- use an Opsvorn ingest key as the HEC token

Opsvorn accepts JSON events, raw text and metric events, with or without gzip compression.

## Set up

1. Create an ingest key under **Data sources → Ingest keys**.
2. Point the sender at `https://<opsvorn>/services/collector` (or the `/event` path) and use the key as the token.
3. Open **Logs** and filter on the sender's sourcetype, e.g. `source:payments`.

The Splunk HEC guide under **Data sources → Get started** fills in these snippets with your URL and key.

**Fluent Bit.** The `splunk` output sends to `/services/collector/event`.

```ini
[OUTPUT]
    Name              splunk
    Match             *
    Host              opsvorn.example.com
    Port              443
    TLS               On
    Splunk_Token      <OPSVORN_INGEST_KEY>
    Event_Sourcetype  app
    Compress          gzip
```

**Vector.** Health checks and indexer acknowledgements work the same way as with Splunk.

```yaml
sinks:
  opsvorn:
    type: splunk_hec_logs
    inputs: [app_logs]
    endpoint: https://opsvorn.example.com
    default_token: <OPSVORN_INGEST_KEY>
    sourcetype: app
    compression: gzip
    encoding:
      codec: json
```

**Logstash.** Use the `http` output. Logstash sends a field that is missing as the literal text `%{…}`.

```
output {
  http {
    url => "https://opsvorn.example.com/services/collector/event"
    http_method => "post"
    format => "json_batch"
    headers => { "Authorization" => "Splunk <OPSVORN_INGEST_KEY>" }
    mapping => { "event" => "%{message}" "host" => "%{[host][name]}" "sourcetype" => "logstash" }
  }
}
```

**OpenTelemetry Collector** (contrib distribution). Use this for pipelines that already send to Splunk. New pipelines can send OTLP directly.

```yaml
exporters:
  splunk_hec:
    endpoint: https://opsvorn.example.com/services/collector
    token: <OPSVORN_INGEST_KEY>
    source: otel
    sourcetype: otel
```

**curl**

```sh
curl https://opsvorn.example.com/services/collector/event -H "Authorization: Splunk <OPSVORN_INGEST_KEY>" \
  -d '{"event": {"message": "Payment captured", "level": "info", "amount": 42.5},
       "sourcetype": "payments", "host": "web-1", "fields": {"service": "payments", "env": "production"}}'

printf 'deploy started\ndeploy finished\n' | curl "https://opsvorn.example.com/services/collector/raw?sourcetype=deploy&host=ci-1" \
  -H "Authorization: Splunk <OPSVORN_INGEST_KEY>" --data-binary @-
```

## Reference

### Endpoints

All paths are under `/services/collector`.

| Method and path | Purpose |
|---|---|
| `POST /`, `/event`, `/event/1.0` | JSON events: one or more concatenated `{…}` envelopes, or NDJSON |
| `POST /raw`, `/raw/1.0` | Raw text. Each line becomes one log. |
| `POST /ack` | Indexer acknowledgement status: `{"acks":[0,1]}` returns `{"acks":{"0":true,"1":true}}` |
| `GET /health`, `/health/1.0` | Returns `{"text":"HEC is healthy","code":17}`. Needs no token. |

Request bodies may be gzip-compressed (`Content-Encoding: gzip`).

### Authentication

Send the ingest key in any of these ways:

- `Authorization: Splunk <key>` (any scheme works, as does the bare key)
- the `?token=<key>` query parameter

### Responses

Responses use Splunk's status codes and body shape, `{"text": "...", "code": N}`.

| HTTP status | Code | Text | Meaning |
|---|---|---|---|
| 200 | 0 | `Success` | Stored. Includes an `ackId` when the request has a channel. |
| 401 | 2 | `Token is required` | No token was sent |
| 401 | 3 | `Invalid authorization` | An `Authorization` scheme was sent without a token |
| 403 | 4 | `Invalid token` | The key is unknown or revoked |
| 400 | 5 | `No data` | The body is empty |
| 400 | 6 | `Invalid data format` | The JSON is malformed |
| 400 | 10 | `Data channel is missing` | `/ack` was called without a channel |
| 400 | 11 | `Invalid data channel` | The channel is not 1–128 characters of `A-Za-z0-9._:-` |
| 400 | 12 | `Event field is required` | An envelope has no `event` |
| 400 | 13 | `Event field cannot be blank` | `event` is an empty string |
| 503 | 9 | `Server is busy` | Storage is saturated. Sent with `Retry-After: 30`. |
| 413 | | `{"text": "..."}` | The body is too large (see Limits) |

**Partial failures.** As in Splunk, events before a malformed one are stored. The error response includes `invalid-event-number`, the zero-based index of the first event that was not stored.

**Channels and acknowledgements.** The channel is read from the `X-Splunk-Request-Channel` header or the `?channel=` query parameter. When a channel is present, every success response carries an `ackId`. Opsvorn stores data before it answers, so `/ack` always reports `true` for an ID it issued. An ID is forgotten once it has been queried. Opsvorn tracks up to 10,000 channels with 10,000 pending IDs each. Unlike Splunk, Opsvorn doesn't require a channel on `/event` or `/raw`.

### Event mapping

The envelope `{"time", "host", "source", "sourcetype", "index", "fields", "event"}` maps as follows. The `?host=`, `?source=`, `?sourcetype=` and `?index=` query parameters set defaults for envelopes that don't have those keys.

| Opsvorn field | Comes from |
|---|---|
| timestamp | `time` (epoch seconds, fractions allowed; milliseconds and nanoseconds are recognised), else the event's own time field, else the receive time |
| source | `sourcetype`, else `splunk` |
| host | `host`, else `fields.host.name` or `fields.hostname`, else the event's `host`, else `?host=` |
| service | `fields`: `service`, `service.name`, `service_name` or `app` |
| env | `fields`: `env`, `environment`, `deployment.environment` or `deployment.environment.name` |
| version | `fields`: `version` or `service.version`. Stored as the `version` tag. |
| status | `fields`: `level`, `severity`, `otel.log.severity.text`, `log.level` or `loglevel` |
| trace and span ids | `fields`: `trace_id`, `traceId` or `trace.id`, and `span_id`, `spanId` or `span.id` |
| tags | `index` becomes the `index` tag. Every other `fields` entry becomes a tag (up to 50 tags). |
| attributes | `source` is stored as `splunk.source`. The remaining keys of an object event are also stored here. |

**Event bodies:**

- **Object events.** The message is read from `message`, `msg`, `log` or `event`. The event's own keys take precedence over `fields`:
  - `level`, `severity`, `status`, `loglevel`, `log_level`, `levelname`, `log.level` or `severity_text` set the status
  - `service`, `service.name` or `dd.service` set the service
  - `env`, `environment`, `service.environment`, `deployment.environment` or `dd.env` set the env
  - `version`, `service.version` or `dd.version` set the version
  - `trace_id`, `traceId`, `trace.id`, `dd.trace_id` or `otel.trace_id` set the trace id (span ids likewise)
  - `@timestamp`, `timestamp`, `time`, `ts`, `date` or `datetime` set the time, but only when the envelope has no `time`

  The remaining keys become attributes.
- **Wrapped events.** The `{"message": {…}}` wrapper that splunk-logging and Winston send is unwrapped first.
- **String events** that contain JSON are merged in the same way. Other strings are used as the message.

**Metric events** become gauges. They are sent with `"event": "metric"` and come in two forms:

- `fields.metric_name` plus `fields._value`
- one or more `fields["metric_name:<name>"]` values, as in Splunk's multi-metric format

The other `fields` become metric tags, along with `index` and `sourcetype`. A metric event with no numeric value is rejected. It is counted on **Data sources → Get started** and doesn't fail the request.

**Raw endpoint.** Each line becomes one log. Lines that contain JSON are merged as above. Defaults come only from the query parameters.

**Not supported:** index routing. Opsvorn has no indexes, so `index` is kept only as a tag. Logs and metrics are recorded under the usage source `splunk`.

### Limits

- Request bodies are limited to 16 MB compressed (`OPSVORN_INTAKE_MAX_BODY_MB`) and 64 MB after decompression (`OPSVORN_INTAKE_MAX_DECOMPRESSED_MB`). Larger bodies get a 413.
- Each event has at most 50 tags. At most five parse errors are reported per request.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `403 {"code":4}` | The ingest key is wrong or was revoked. Create a new one under **Data sources → Ingest keys**. |
| `400 {"code":6,"invalid-event-number":N}` | Event N isn't valid JSON. Events before it were stored, so resend only from N onwards. |
| Logs show `%{message}` | A Logstash `mapping` refers to a field the event doesn't have. |
| Every log has source `splunk` | The sender sets no `sourcetype`. Set one in the sender, or add `?sourcetype=` to the URL. |
| `service` is empty | HEC has no service field. Add `fields.service` (in Vector, list it in `indexed_fields`), or put a `service` key in JSON events. |
| `503 {"code":9}` | Opsvorn's write queue is full. Senders retry after 30 seconds. |

### Measured throughput

20 requests of 1,000 JSON events each to `/services/collector/event`: **3,654 events/s** (0.7 MB/s), measured end to end into the log store.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while about 30 other build agents were running (load average 40 to 54). Treat the figure as a lower bound. The log write path, not the parser, sets the limit.

### What was tested

- **Tested against Opsvorn:** request shapes captured from the `splunk-logging` npm package and Vector's HEC sink source, the curl commands, metric events in both forms, gzip, channels and acks, and every error code above.
- **Not run against Opsvorn (expected to work):**
  - the Fluent Bit, Vector, Logstash and Collector configurations, which follow each tool's documentation
  - Splunk's exact 413 body
  - accepting `/event` and `/raw` without a channel, which Splunk can require when acknowledgements are on

## Try it locally

`PORT=4005 pnpm --filter @opsvorn/server exec tsx scripts/dev-shippers.ts` sends three kinds of HEC traffic:

- payment events from the `splunk-logging` format, with indexed `fields`
- egress-proxy lines to `/raw`
- HEC metric events

Sign in as `dev@example.com` / `opsvorn-dev-pass`.
