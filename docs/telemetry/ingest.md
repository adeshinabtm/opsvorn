# Telemetry intake

Opsvorn accepts metrics, logs and traces over the protocols that agents, SDKs and log shippers already speak: OpenTelemetry (OTLP/HTTP), the Datadog Agent and API, Prometheus (remote write and scraping), Loki push, Zipkin and StatsD/DogStatsD. Every format is normalized into Opsvorn's metric samples, log events and spans and handed to the telemetry stores.

Send data to **the address of your Opsvorn**, which the examples below write as `https://opsvorn.example.com`. Standard OTLP clients need only that address and a write-only key. **Data sources** (`/data-sources`) includes:

- **Get started**: copy-paste configuration for each source, with your base URL filled in. You can create an ingest key from the same page and send a test event.
- **Cloud**: provider-managed telemetry, including AWS CloudWatch and CloudTrail, Azure Monitor and Event Hubs, and Google Cloud Logging and Monitoring.
- **Dev tools**: delivery, build and deployment signals.
- **Ingest keys**: create, rename and revoke keys.
- **Scrape targets**: Prometheus endpoints that Opsvorn pulls metrics from.
- **Usage**: what was received, by signal and by source.
- **Retention**: how long each signal is kept.

```mermaid
flowchart LR
  SDK[OTel SDKs / Collector] -->|OTLP/HTTP| I
  DD[Datadog Agent / API clients] -->|series · sketches · logs| I
  P[Prometheus / Alloy] -->|remote write| I
  L[Promtail / Alloy / Fluent Bit] -->|Loki push| I
  Z[Zipkin reporters] -->|/api/v2/spans| I
  S[StatsD / DogStatsD clients] -->|UDP| SD[StatsD listener]
  X[/metrics endpoints/] -->|scraped by the leader| SC[Scraper]
  subgraph opsvorn[Opsvorn]
    I[Intake routes<br>auth · decompression · decoding]
    SD
    SC
    N[Normalize<br>MetricSample · LogInput · SpanInput]
    U[(telemetry_usage)]
    I --> N
    SD --> N
    SC --> N
    N --> M[writeMetrics]
    N --> G[writeLogs]
    N --> T[writeSpans]
    N --> U
  end
```

## Opsvorn Agent

Open **Opsvorn Agent** (`/agent`), create an ingest key and run the command it shows. The key can only send data and is shown once.

```sh
curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo env \
  OPSVORN_URL=https://opsvorn.example.com \
  OPSVORN_INGEST_KEY=vgi_... \
  OPSVORN_ENV=production \
  OPSVORN_TAGS=team:shop,role:web \
  OPSVORN_LOG_FILES='shop=/srv/shop/logs/*.log,nginx=/var/log/nginx/*.log' \
  OPSVORN_JOURNAL=true \
  sh
```

The installer supports Linux with systemd and glibc 2.28 or later (Amazon Linux 2023, Debian
10+, RHEL 8+, Ubuntu 20.04+). It uses the Node.js of the machine if that is 20.19 or later, and
otherwise installs a verified copy for the agent only. The agent runs as the user
`opsvorn-agent`, without root. Its settings are in `/etc/opsvorn-agent/agent.env` and its
output is in `journalctl -u opsvorn-agent`.

Run the command again to update the agent or to change a setting: a setting you name replaces
its earlier value, and the others stay as they are. To remove the agent, its settings and its state:

```sh
curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo sh -s -- --uninstall
```

The **Reporting hosts** list on `/agent` uses the latest report from the agent itself, not other
telemetry with the same host name. It shows `stale` after 3 minutes without a report and `down`
after 30 minutes; a tagged agent that has never reported is `down`.

The agent page has the steps for Windows, macOS and Kubernetes as well. Everywhere else, the
agent is one file for Node.js 20.19 or later:

```sh
curl -fsSLO https://opsvorn.example.com/install/opsvorn-agent.mjs
OPSVORN_URL=https://opsvorn.example.com OPSVORN_INGEST_KEY=vgi_... node opsvorn-agent.mjs
```

| Setting | Default | Description |
| --- | --- | --- |
| `OPSVORN_URL` | required | Address of your workspace |
| `OPSVORN_INGEST_KEY`, `OPSVORN_INGEST_KEY_FILE` | required | The ingest key, or a file that contains it |
| `OPSVORN_LOG_FILES` | none | Files to collect, separated by commas (see below) |
| `OPSVORN_JOURNAL` | `false` | `true` collects the systemd journal |
| `OPSVORN_ENV` | `production` | Environment of everything the agent sends |
| `OPSVORN_TAGS` | none | Tags of everything the agent sends, for example `team:shop,role:web` |
| `OPSVORN_SERVICE` | `host` | Service of the host's metrics and of files without a service |
| `OPSVORN_HOSTNAME` | the machine's name | Name of the host |
| `OPSVORN_CLOUD_PROVIDER`, `OPSVORN_CLOUD_REGION` | detected | Cloud of the host. On Windows, set them yourself |
| `OPSVORN_SCRAPE` | none | Prometheus endpoints to read every 30 seconds, separated by commas (see below) |
| `OPSVORN_OTLP_PORT` | `4318` | Local port for OpenTelemetry and events |
| `OPSVORN_GRPC_PORT` | `4317` | Port for OpenTelemetry over gRPC |
| `OPSVORN_STATSD_PORT` | `8125` | UDP port for StatsD and DogStatsD |
| `OPSVORN_TRACING_PORT` | `8126` | Port for the tracing libraries of Datadog |
| `OPSVORN_SYSLOG_PORT` | off | TCP and UDP port for syslog, usually `514` |
| `OPSVORN_GRAPHITE_PORT` | off | TCP and UDP port for Graphite, usually `2003` |
| `OPSVORN_GRAPHITE_TEMPLATES` | none | How Graphite paths become tags, separated by `;`. See [Graphite](../ingest/graphite.md) |
| `OPSVORN_NETFLOW_PORT` | off | UDP port for NetFlow, IPFIX and sFlow, usually `2055` |
| `OPSVORN_TRAPS_PORT` | off | UDP port for SNMP traps, usually `162` |
| `OPSVORN_LISTEN_HOST` | none | Another IPv4 address for all of these ports. `0.0.0.0` receives from other machines on every address |
| `OPSVORN_OTLP_HOST` | none | The address of a container network to listen on, so that containers can reach the agent |
| `OPSVORN_WORKLOAD_SECURITY` | `false` | `true` reports programs that start, changes to important files, new ports and kernel modules. Linux only. See [Workload protection](../security/workload.md) |
| `OPSVORN_WATCH_FILES` | none | More files to watch for changes: absolute paths separated by commas, `*` allowed |
| `OPSVORN_HOST_ROOT` | none | Where the files of the host are when the agent runs in a container, such as `/host` |
| `OPSVORN_STATE_DIR` | `~/.opsvorn-agent` | Where the agent keeps its place in the logs. Keep it across restarts |

**Log files.** Each entry is an absolute path; `*` matches any part of a name. Put the name of the
service in front, as in `shop=/srv/shop/app.log`. An [integration](../integrations.md) parses
the lines of its own source, which is the service unless you name it: `shop:nginx=/var/log/nginx/access.log`.
The agent reads text and JSON lines, follows rotated files to their end, and keeps a stack
trace together. It starts at the end of files that already have lines, and never sends a
file it was not given. Lines are cut at 64 KiB. Redact secrets before you write them to a log.
After a crash, the last batch can arrive twice.

**Ports.** Every port answers programs on the same machine only. To collect from other machines
and network devices, set `OPSVORN_LISTEN_HOST` and admit only those senders in the firewall,
because syslog, StatsD, Graphite and SNMP traps carry no password. `0`, `off` or `false`
closes a port that is open by default.

**Prometheus endpoints.** Each entry of `OPSVORN_SCRAPE` is a web address the agent can reach. Put a
name in front to set the `job` label, as in `payments=http://localhost:9102/metrics`. Up to 50 are
read. An address may contain a user name and password.

**Containers.** On a Docker host, set `OPSVORN_OTLP_HOST=172.17.0.1` and start containers with
`--add-host host.docker.internal:host-gateway`; they then send OpenTelemetry to
`http://host.docker.internal:4318`. To collect their console output, set Docker's log driver
to `journald` and turn on `OPSVORN_JOURNAL`. On Kubernetes, use the
cluster collector instead (**Data sources → Kubernetes**).

**Health.** `curl http://127.0.0.1:4318/healthz` answers 200 once reports arrive, and 503 with
`lastReport` and `failedFiles` when something is wrong. CPU, memory, disk, network and load are
reported every 15 seconds.

Set these variables in the **instrumented application's** environment, not just the agent's:

```dotenv
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
OTEL_SERVICE_NAME=checkout
OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production,cloud.provider=azure,cloud.region=eastus
```

OTLP/HTTP JSON and protobuf pass through to `/v1/logs`, `/v1/metrics` and `/v1/traces`.
It forwards
upstream status codes to the SDK, which owns retry/buffering. Batches are limited to 8 MiB.
Traces require application instrumentation. A release job on the host can record a change:

```sh
curl --fail http://127.0.0.1:4318/v1/events \
  -H 'Content-Type: application/json' \
  -d '{"title":"Checkout deployed","kind":"deployment","version":"2.4.1","alert_type":"success"}'
```

The agent sends these events to `/api/v1/events` with the host, environment, service and
cloud tags. For account-wide managed services that do not expose files or OTLP on the host,
use the existing [AWS](../ingest/aws.md), [Azure](../ingest/azure.md) or [Google Cloud](../ingest/gcp.md)
connectors instead of putting cloud credentials in the agent. Rotate keys under **Data sources
→ Ingest keys**, replacing the mounted key and restarting the agent before revoking the old one.

Choose **Create dashboard** to save the [Cloud operations preset](dashboards.md). **Monitor
metrics**, **Monitor logs**, **Monitor events** and **Monitor traces** start a [query
monitor](monitors.md) with a matching query. Select a service for escalation, and/or configured
email, Teams, Slack or webhook channels. Test alerts on explicitly approved test destinations.

## Endpoints

| Protocol | Method and path | Signals | Request formats | Success response | Usage source |
|---|---|---|---|---|---|
| OTLP/HTTP | `POST /v1/traces` | spans | `application/x-protobuf`, `application/json` | `200`, an `ExportTraceServiceResponse` in the request's format | `otlp` |
| | `POST /v1/metrics` | metrics | same | `200`, `ExportMetricsServiceResponse` | `otlp` |
| | `POST /v1/logs` | logs | same | `200`, `ExportLogsServiceResponse` | `otlp` |
| Datadog | `POST /api/v1/series` | metrics | JSON | `202 {}` | `datadog` |
| | `POST /api/v2/series` | metrics | JSON, or protobuf (the Agent) | `202 {}` | `datadog` |
| | `POST /api/beta/sketches` | metrics | protobuf (Agent distributions) | `202 {}` | `datadog` |
| | `POST /api/v1/distribution_points` | metrics | JSON | `202 {}` | `datadog` |
| | `POST /api/v1/check_run` | metrics (`<check>.status`) | JSON | `202 {}` | `datadog` |
| | `POST /api/v2/logs` | logs | JSON object or array, NDJSON, `text/plain` (one log per line) | `202 {}` | `datadog` |
| | `POST /v1/input`, `POST /v1/input/<key>` | logs | as `/api/v2/logs` (legacy HTTP intake) | `200 {}` | `datadog` |
| | `GET /api/v1/validate` | | | `200 {"valid":true}` when the key is valid | |
| | `POST /intake`, `/api/v1/metadata`, `/api/v2/host_metadata` | | Agent metadata | `202 {}`; updates the host inventory (see [Host metadata](../ingest/datadog-apm.md#host-metadata)) | |
| | `POST /api/v0.2/traces`, `/api/v0.2/stats` | spans | trace-agent protobuf; stats in msgpack (counted, not stored) | `202 {}` | `datadog` |
| | `PUT` or `POST /datadog/<key>/v0.3/traces` to `/v0.7/traces` | spans | msgpack or JSON from Datadog tracing libraries (see [Datadog APM](../ingest/datadog-apm.md#tracer-endpoints)) | `200`, with `rate_by_service` from v0.4 on | `datadog` |
| Prometheus remote write 1.0 | `POST /api/v1/prom/write`, `POST /prometheus/api/v1/write` | metrics | snappy-compressed protobuf `WriteRequest` | `204` | `prometheus` |
| Loki push | `POST /loki/api/v1/push` | logs | snappy-compressed protobuf `PushRequest`, or JSON | `204` | `loki` |
| Zipkin v2 | `POST /api/v2/spans`, `POST /zipkin/api/v2/spans` | spans | JSON span list, or proto3 `ListOfSpans` | `202` | `zipkin` |
| StatsD / DogStatsD | UDP `OPSVORN_STATSD_HOST:OPSVORN_STATSD_PORT` | metrics | StatsD lines | none (UDP) | `statsd` |
| OTLP/gRPC | `OPSVORN_OTLP_GRPC_PORT` (see [OTLP/gRPC](../ingest/otlp-grpc.md)) | spans, metrics, logs | gRPC, protobuf | gRPC `OK` | `otlp` |
| Datadog APM agent port | `OPSVORN_APM_AGENT_PORT` (see [Datadog APM](../ingest/datadog-apm.md)) | spans | the tracer endpoints above, at the root | as above | `datadog` |
| Fluent Forward | `OPSVORN_FLUENT_PORT` (see [Fluent Bit and Fluentd](../ingest/fluent.md)) | logs | Forward protocol v1 (msgpack) | an `ack` when the shipper asks for one | `fluent` |
| Jaeger remote sampling | `GET /sampling?service=<name>` (see [Sampling](../ingest/sampling.md)) | | | `200` with the service's rates, `304` or `404` | |
| Prometheus scrape | Opsvorn pulls the target's `/metrics` URL | metrics | Prometheus text 0.0.4, OpenMetrics 1.0 text | | `scrape` |
| [Syslog](../ingest/syslog.md) | UDP and TCP `OPSVORN_SYSLOG_HOST:OPSVORN_SYSLOG_PORT`, TLS on `OPSVORN_SYSLOG_TLS_PORT` | logs | RFC 5424, RFC 3164; octet-counted or newline framing | none (socket) | `syslog` |
| [Splunk HEC](../ingest/splunk-hec.md) | `POST /services/collector`, `/services/collector/event`, `/services/collector/raw` | logs, metrics | HEC JSON events (concatenated or NDJSON), raw text, metric events | `200 {"text":"Success","code":0}` | `splunk` |
| [Elasticsearch bulk](../ingest/elasticsearch.md) | `POST /elasticsearch/_bulk`, `/elasticsearch/<index>/_bulk`, `/elasticsearch/<index>/_doc` | logs | bulk NDJSON (`index` and `create` actions), single documents | `200`, an Elasticsearch bulk response | `elasticsearch` |
| [InfluxDB line protocol](../ingest/influxdb.md) | `POST /api/v2/write`, `POST /write` (also under `/influxdb`) | metrics | line protocol | `204` | `influxdb` |
| [Graphite](../ingest/graphite.md) | TCP and UDP `OPSVORN_GRAPHITE_HOST:OPSVORN_GRAPHITE_PORT` | metrics | plaintext `path value timestamp`, with tags and templates | none (socket) | `graphite` |
| [Platform drains](../ingest/platforms.md) | `POST /drains/<platform>/<drain token>` | logs, metrics, events | Heroku logplex, Vercel and Netlify JSON (signature checked), Cloudflare Logpush NDJSON | `200` | `heroku`, `vercel`, `netlify`, `cloudflare` |

The Datadog paths `/api/v1/series`, `/api/v1/validate` and so on live at the root alongside Opsvorn's own REST API under `/api/v1`. Their names don't collide with Opsvorn's API routes.

## Authentication

### Ingest keys

An ingest key (`vgi_…`) authenticates telemetry senders and nothing else: it cannot read data or call the REST API.

- **Create a key** in **Data sources → Ingest keys**, or with `POST /api/v1/ingest-keys` (admin role).
- **The token is shown once.** Opsvorn stores only its SHA-256 hash and a short prefix such as `vgi_3fQ9xk2a`, so you can recognize the key later.
- **Rename or revoke** keys at any time; every change is written to the audit log.
- **`lastUsedAt`** is updated at most once a minute per key.

The intake accepts the key from the first of these that is present:

| Where | Example | Typical client |
|---|---|---|
| `DD-API-KEY` header | `DD-API-KEY: vgi_…` | Datadog Agent and libraries |
| `X-Opsvorn-Key` or `X-API-Key` header | `X-Opsvorn-Key: vgi_…` | OTel SDKs (`OTEL_EXPORTER_OTLP_HEADERS`), scripts |
| A vendor key header: `X-Amz-Firehose-Access-Key`, `X-Honeycomb-Team`, `Api-Key`, `X-Insert-Key`, `X-License-Key`, `X-SF-Token` or `Lightstep-Access-Token` | `X-Honeycomb-Team: vgi_…` | Amazon Data Firehose, exporters already configured for another vendor (only the endpoint changes) |
| `Authorization: Bearer <key>` (or `Token <key>`, `Splunk <key>`, any other scheme, or the bare key) | `Authorization: Bearer vgi_…` | OTel Collector, curl, Prometheus `authorization`, Splunk HEC clients |
| `Authorization: ApiKey <key>`, or `ApiKey base64(id:key)` with the key as the secret | `api_key: "opsvorn:vgi_…"` | Elasticsearch clients (Beats, Logstash) |
| HTTP Basic, with the key as the password and any username | `basic_auth: {username: opsvorn, password: vgi_…}` | Promtail, Alloy, Prometheus `basic_auth`, Fluent Bit |
| Query parameter `api-key`, `api_key`, `dd-api-key` or `apikey` | `…/api/v2/spans?api-key=vgi_…` | Reporters that can't set headers |
| Path segment | `POST /v1/input/vgi_…` | Legacy Datadog log forwarders |

Prefer headers to query parameters: URLs end up in proxy and access logs. Opsvorn itself logs only the route pattern when an intake request fails.

**Personal API keys** (`vgl_…`, created under Profile → API keys) also work. The effective role is the lower of the key's role and its user's role, and it must be **responder or above**; a viewer key gets `403`.

**Signed-in users** with the responder role can post to the intake from the Opsvorn UI itself; this is how **Send a test event** works. Only same-origin requests are accepted, and cross-site requests are refused.

**Caching.** Key lookups are cached in memory so busy senders don't query the database on every request:

| Lookup result | Cached for |
|---|---|
| Valid ingest key | 60 s |
| Valid user API key | 15 s |
| Unknown or invalid key | 30 s |

Renaming or revoking an ingest key clears it from the cache of the instance that handled the change immediately. Other replicas stop accepting a revoked key within 60 s.

**Errors.**

- `401`: the key is missing, unknown or revoked. The body explains where to put a key.
- `403`: the key's role is too low, or the request came from another site.

OTLP endpoints return errors as a `google.rpc.Status`, in protobuf or JSON depending on the request.

## Requests and responses

**Content-Type.**

- OTLP accepts `application/x-protobuf` and `application/json`.
- The Datadog endpoints take JSON. Logs also accept `application/x-ndjson` and `text/plain`, and `/api/v2/series` also accepts the Agent's protobuf.
- Zipkin and Loki accept JSON or protobuf. Remote write accepts protobuf only.
- When the header is missing, Opsvorn sniffs the body: JSON starts with `{` or `[`; anything else is treated as protobuf.
- Unsupported types get `415`, with a message listing the accepted ones.

**Content-Encoding.**

| Encoding | Notes |
|---|---|
| `gzip`, `x-gzip` | |
| `deflate` | Zlib-wrapped or raw. |
| `br` | |
| `snappy` | Block format, or the framing format, detected automatically. |
| `x-snappy-framed` | |
| `zstd` | Requires Node.js 22.15+. Older runtimes answer `415`. |

- Stacked encodings are undone in reverse order.
- A gzip body without a `Content-Encoding` header is recognized by its magic bytes.
- Loki clients snappy-compress protobuf bodies without sending a `Content-Encoding` header, as the push protocol specifies. Opsvorn detects this. The Loki and remote write endpoints also accept uncompressed protobuf.

**Limits.**

| Limit | Default | Response when exceeded |
|---|---|---|
| Request body as sent (`OPSVORN_INTAKE_MAX_BODY_MB`) | 16 MB | `413` |
| Body after decompression (`OPSVORN_INTAKE_MAX_DECOMPRESSED_MB`) | 64 MB | `413` |

Decompression is bounded as it runs, so a compression bomb is rejected without first being inflated in full.

**Validation.**

- Records that can't be used are dropped and counted as rejected in usage. Examples: a span without a valid trace id, a metric point with a non-numeric value, a Loki entry without a timestamp.
- The rest of the payload is accepted.
- If nothing in a payload is usable, the non-OTLP endpoints answer `400` with up to five reasons: `{"error": "...", "errors": [...]}`. OTLP endpoints answer `200` with `partialSuccess`, as below.
- A body that can't be parsed at all, such as invalid JSON or truncated protobuf, is a `400` that says what is wrong.

**Storage failures.**

- If a store throws, the intake answers `503` with `Retry-After: 30`. OTLP exporters, Prometheus, Promtail and the Datadog Agent all retry `5xx` responses.
- If a store rejects some records, the request still succeeds. OTLP responses then carry `partialSuccess` with the rejected count (`rejected_spans`, `rejected_log_records` or `rejected_data_points`) and up to five reasons:

  ```json
  { "partialSuccess": { "rejectedDataPoints": 2, "errorMessage": "…" } }
  ```

**CORS for browser SDKs.**

- Admins list the sites that may post directly from a browser under **Data sources > Ingest keys > Browser origins** (`PUT /telemetry/browser-origins {origins}`). `https://*.example.com` allows every subdomain. The list applies to `/v1/traces`, `/v1/metrics`, `/v1/logs`, `/api/v2/logs`, `/api/v2/spans` and `/zipkin/api/v2/spans`.
- Cookies are never accepted cross-origin, so browsers send an ingest key in a header.
- A key shipped to browsers is public: create a dedicated one, and revoke it if it is abused.

## How fields are mapped

Every source ends up in the same three record shapes:

| Record | Fields |
|---|---|
| Metric sample | `name`, `kind` (`gauge`, `count`, `rate` or `distribution`), `timestamp` in epoch ms, `value`, optional `summary {count, sum, min, max}`, `tags`, `host`, `unit`, `description` |
| Log | `timestamp` in epoch ms, `status` (`critical`, `error`, `warn`, `info`, `debug` or `trace`), `message`, `service`, `host`, `source`, `env`, `attributes`, `tags`, `traceId`, `spanId` |
| Span | `traceId` (32 hex characters), `spanId` (16), `parentSpanId`, `service`, `name`, `resource`, `kind`, `startUs` and `durationUs` in microseconds, `status`, `statusMessage`, `env`, `host`, `version`, `attributes`, `resourceAttributes`, `events`, `links` |

**Shared conventions.**

- **Identifiers:**
  - Trace and span ids are lowercase hex.
  - 64-bit trace ids (Zipkin, Datadog) are left-padded to 128 bits.
  - All-zero ids are rejected.
  - Protobuf byte ids are converted to hex.
- **Tags:**
  - Datadog-style tags `key:value` become `{key: "value"}`.
  - A tag without a value (`canary`) becomes `{canary: ""}`.
- **Log levels** are normalized to `critical`, `error`, `warn`, `info`, `debug` or `trace`. Opsvorn understands:
  - Common names and spellings, such as `warning`, `err`, `fatal`, `notice` and `verbose`.
  - Syslog severities 0–7 sent as text.
  - OTel severity numbers 1–24.

## OpenTelemetry (OTLP/HTTP)

Both `http/protobuf` and `http/json` are supported, with or without compression.

The JSON encoding follows the OTLP spec:

- Field names are lowerCamelCase.
- Ids are hex.
- Enums may be integers or names.
- 64-bit integers may be strings or numbers.
- `bytesValue` is base64.

### Collector

```yaml
exporters:
  otlphttp/opsvorn:
    endpoint: https://opsvorn.example.com
    headers:
      Authorization: "Bearer <OPSVORN_INGEST_KEY>"
    compression: gzip

service:
  pipelines:
    traces:  { receivers: [otlp], processors: [batch], exporters: [otlphttp/opsvorn] }
    metrics: { receivers: [otlp], processors: [batch], exporters: [otlphttp/opsvorn] }
    logs:    { receivers: [otlp], processors: [batch], exporters: [otlphttp/opsvorn] }
```

### SDK environment variables

```sh
export OTEL_SERVICE_NAME="checkout"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,service.version=1.4.2"
export OTEL_EXPORTER_OTLP_ENDPOINT="https://opsvorn.example.com"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_HEADERS="x-opsvorn-key=<OPSVORN_INGEST_KEY>"
```

The SDK appends `/v1/traces`, `/v1/metrics` and `/v1/logs` itself.

To export over gRPC instead, turn on Opsvorn's OTLP/gRPC listener (see [OTLP/gRPC](../ingest/otlp-grpc.md)).

### Resource attributes

| Resource attribute | Becomes |
|---|---|
| `service.name` | service |
| `host.name`, else `host.id`, else `k8s.node.name` | host |
| `deployment.environment.name`, else `deployment.environment` | env |
| `service.version` | `version` on spans; the tag `version` on metrics and logs |
| Any other resource attribute | Tags, stringified, on metrics and logs; `resourceAttributes` on spans |
| Instrumentation scope name and version | Attributes `otel.scope.name` and `otel.scope.version` on spans and logs |

### Metrics

| OTLP metric | Opsvorn sample |
|---|---|
| Gauge | `gauge` |
| Sum, monotonic, delta temporality | `count` |
| Sum, monotonic, cumulative temporality | `count`, the increase since the previous point of the series (see [Counters](#counters-cumulative--delta)) |
| Sum, non-monotonic | `gauge` |
| Histogram and exponential histogram | `distribution` with `summary {count, sum, min, max}` for the interval. Cumulative points are subtracted bucket by bucket. When min or max is missing, it is estimated from the occupied buckets. |
| Summary | A `distribution` with the interval's count and sum, plus `<name>.quantile` gauges tagged `quantile:<q>` |

Data point attributes become tags. Points flagged "no recorded value" are skipped.

### Logs

- **Body:**
  - A string body is the message.
  - A map or array body is serialized as JSON for the message, and its keys are also merged into the attributes.
- **Level:** severity number and text become the status.
- **Event name:** `event_name` becomes the attribute `event.name`.
- **Trace context:** `trace_id` and `span_id` link the log to its trace.
- **Timestamp:** when `time_unix_nano` is 0, the observed time is used.

### Spans

- **Kind:** unspecified spans become `internal`.
- **Status:** `ok`, `error` or `unset`, with its message.
- **Events and links** are kept with their attributes.

## Datadog Agent and API

Point an existing Agent at Opsvorn with an Opsvorn ingest key as its API key:

```yaml
# /etc/datadog-agent/datadog.yaml
api_key: <OPSVORN_INGEST_KEY>
dd_url: https://opsvorn.example.com
serializer_compressor_kind: zlib

logs_enabled: true
logs_config:
  force_use_http: true
  logs_dd_url: opsvorn.example.com:443
  logs_no_ssl: false
  compression_kind: gzip

apm_config:                           # traces: see Datadog APM
  enabled: true
  apm_dd_url: https://opsvorn.example.com
```

To forward **profiles** from Datadog profilers, the trace-agent must run: set `apm_config.enabled: true`
and `apm_config.profiling_dd_url: https://opsvorn.example.com/api/v2/profile`. See
[Continuous profiler](profiling.md#datadog-profilers-through-the-datadog-agent) for where the Agent then sends traces.

**Metric series.**

- v1 sends `points: [[ts_seconds, value]]`, with `type` set to `gauge`, `count` or `rate`, plus `interval`, `host`, `tags` and `device`.
- v2 sends `points: [{timestamp, value}]`. `type` is 0 (unspecified, treated as a gauge), 1 (count), 2 (rate) or 3 (gauge). It also carries `resources: [{type: "host", name}]`, `unit` and `interval`.
- The `device` field becomes the tag `device`.
- Timestamps may be in seconds or milliseconds; a missing or zero timestamp means now.

**Other metric payloads.**

- Sketches and distribution points become distribution summaries.
- Service checks become `<check>.status` gauges (0 ok, 1 warning, 2 critical, 3 unknown).

**Logs.**

| Field | Becomes |
|---|---|
| `message`, `msg` or `log` | message. A message that is itself a JSON object is parsed into attributes. |
| `status`, `level`, `severity`, `loglevel` or `log_level` | status |
| `service` | service |
| `hostname` or `host` | host |
| `ddsource` or `source` | source |
| `ddtags` (`"k:v,k2:v2"`) or a `tags` array | tags |
| `env`, or the `env` tag | env |
| `timestamp`, `date`, `@timestamp` and similar | timestamp: ms, seconds or ISO 8601 |
| `dd.trace_id` and `dd.span_id` (decimal), or `trace_id` and `span_id` (hex) | trace correlation |
| Everything else | attributes |

The query parameters `ddsource`, `ddtags`, `service` and `hostname` set defaults for every log in the request.

```sh
curl -X POST "https://opsvorn.example.com/api/v2/logs" \
  -H "DD-API-KEY: <OPSVORN_INGEST_KEY>" -H "content-type: application/json" \
  -d '[{"message":"Order 1042 shipped","status":"info","service":"checkout","hostname":"web-1","ddtags":"env:production,team:payments"}]'

curl -X POST "https://opsvorn.example.com/api/v1/series" \
  -H "DD-API-KEY: <OPSVORN_INGEST_KEY>" -H "content-type: application/json" \
  -d '{"series":[{"metric":"checkout.orders","type":"count","interval":10,"points":[['"$(date +%s)"',3]],"host":"web-1","tags":["env:production"]}]}'
```

`GET /api/v1/validate` returns `{"valid":true}` for a valid key. The Agent checks it at startup.

## Prometheus remote write

```yaml
# prometheus.yml
remote_write:
  - url: https://opsvorn.example.com/api/v1/prom/write
    authorization:
      credentials: <OPSVORN_INGEST_KEY>
```

```alloy
prometheus.remote_write "opsvorn" {
  endpoint {
    url = "https://opsvorn.example.com/api/v1/prom/write"
    basic_auth {
      username = "opsvorn"
      password = "<OPSVORN_INGEST_KEY>"
    }
  }
}
```

**Supported versions.**

- Remote write 1.0 (`prometheus.WriteRequest`, snappy-compressed) is supported.
- Requests announcing remote write 2.0 (`proto=io.prometheus.write.v2.Request`) get `415`, and Prometheus falls back to 1.0.

**Labels.**

- `__name__` is the metric name.
- Other labels, `job` and `instance` included, become tags.
- Labels starting with `__` are dropped.

**Metric types.** Remote write sends metadata (the metric type, help and unit) periodically, usually in separate requests. Opsvorn remembers it per metric family and classifies each series:

- **Cumulative:** counters, the `_bucket`, `_count` and `_sum` series of histograms, and the `_count` and `_sum` series of summaries. They are stored as per-series `count` deltas (see [Counters](#counters-cumulative--delta)).
- **Gauge:** gauges, summary quantiles and every other series.
- **Skipped:** `_created` series.
- **No metadata yet:** names ending in `_total`, `_count`, `_sum` or `_bucket` are treated as counters, everything else as gauges.

**Samples.**

- `NaN` samples are staleness markers and are skipped.
- Infinite values and negative counter values are rejected.
- **Native histograms:**
  - Exponential schemas -4 to 8 and custom-bucket histograms are supported.
  - Integer and float histograms are both handled.
  - They become `distribution` summaries of the increase since the previous sample.
  - Gauge histograms (reset hint `GAUGE`) are taken as they are.

## Prometheus scrape

Opsvorn reads Prometheus text-format endpoints: exporters, `/metrics` routes and pushgateways. No Prometheus server is needed.

- **Endpoints in your own network** are read by the Opsvorn Agent. Name them in its `OPSVORN_SCRAPE` setting; see [Opsvorn Agent](#opsvorn-agent).
- **Endpoints on the internet** can be read by Opsvorn itself as scrape targets, described here.

- **Managing targets:** use the **Scrape targets** tab, or the API. Writes require the admin role. A personal `vgl_` key works for scripts.
- **Test scrape:** fetches and parses an endpoint once without storing anything. It returns the sample count, parse errors and the first samples.

```sh
curl -X POST "https://opsvorn.example.com/api/v1/telemetry/scrape-targets" \
  -H "Authorization: Bearer <OPSVORN_API_KEY>" -H "content-type: application/json" \
  -d '{"name":"node-exporter","url":"http://10.0.0.12:9100/metrics","intervalSeconds":30,"tags":{"env":"production"}}'
```

**Target settings.**

| Field | Default | Range and notes |
|---|---|---|
| `intervalSeconds` | 30 | 5–3600 |
| `timeoutMs` | 10000 | 500–60000, never more than the interval |
| `tags` | | Up to 50 |
| `headers` | | Up to 20, for example `Authorization` for a protected endpoint |
| `metricPrefix` | | Prepended to every scraped metric name, e.g. `myapp_`. A `.` separates them unless the prefix already ends in `.`, `_` or `:`. The `up` and `scrape_*` series are never prefixed. |
| `enabled` | true | |

- Credentials in the URL (`https://user:pass@host/metrics`) are moved into an `Authorization: Basic` header.
- Sensitive header values (authorization, cookies, tokens, secrets, keys, passwords) are encrypted at rest with a key derived from the instance secret (AES-256-GCM).
- API responses mask sensitive header values. Send the mask back unchanged to keep a stored value.

**How scraping runs.**

- The leader instance scrapes due targets concurrently (`OPSVORN_SCRAPE_CONCURRENCY`, default 8), each on its own interval with its timeout.
- Each scrape records `lastStatus`, `lastError`, `lastDurationMs`, `lastSampleCount` and `nextScrapeAt`.
- `POST /api/v1/telemetry/scrape-targets/:id/scrape` (responder role) scrapes a target immediately.

**What is stored.**

- Every series gets `job` (the target name) and `instance` (host and port) tags, plus the target's tags.
- Like Prometheus, each scrape also records `up` (1 or 0), `scrape_duration_seconds` and `scrape_samples_scraped`.
- Both the Prometheus text format 0.0.4 and OpenMetrics 1.0 text are supported. This covers:
  - `# HELP`, `# TYPE` and `# UNIT` lines.
  - Escaped label values.
  - Quoted UTF-8 metric and label names.
  - Optional timestamps.
  - `NaN` and `±Inf` values.
  - Exemplars.
  - `_created` series.
  - `# EOF`.
- Counters become per-scrape `count` deltas. OpenMetrics `_created` gives the first scrape of a fresh counter a delta.
- Histograms and summaries become `distribution` summaries. Summary quantiles become `<name>.quantile` gauges tagged `quantile`.
- Untyped metrics become gauges.

**Limits.**

| Limit | Variable | Default |
|---|---|---|
| Response size | `OPSVORN_SCRAPE_MAX_MB` | 32 MB |
| Samples per scrape | `OPSVORN_SCRAPE_SAMPLE_LIMIT` | 200,000 |

Redirects are followed, up to 5. Only `http` and `https` URLs are allowed.

## Loki push (Grafana Alloy, Promtail, Fluent Bit, Vector)

```alloy
loki.write "opsvorn" {
  endpoint {
    url = "https://opsvorn.example.com/loki/api/v1/push"
    basic_auth {
      username = "opsvorn"
      password = "<OPSVORN_INGEST_KEY>"
    }
  }
}
```

```yaml
# promtail.yaml
clients:
  - url: https://opsvorn.example.com/loki/api/v1/push
    basic_auth:
      username: opsvorn
      password: <OPSVORN_INGEST_KEY>
```

**Accepted formats.**

- **Snappy-compressed protobuf `PushRequest`:** the stream's label selector string, plus entries with a timestamp, a line and structured metadata.
- **JSON:** `{"streams":[{"stream":{labels},"values":[["<unix ns>","<line>",{metadata}]]}]}`.
- **Legacy JSON:** `{"streams":[{"labels":"{app=\"x\"}","entries":[{"ts":"<RFC 3339>","line":"…"}]}]}`.

**Stream labels.** The first non-empty label in each row is consumed. Every other label becomes a tag.

| Labels, in order of preference | Become |
|---|---|
| `service_name` (except Loki's placeholder `unknown_service`), `service`, `app`, `job` | service |
| `host`, `hostname`, `instance`, `node` | host |
| `level`, `severity`, `detected_level` | status |
| `env`, `environment` | env |
| `source`, `filename` | source |

**Lines.**

- **JSON lines** (up to 64 KB, `{…}`):
  - `message` or `msg` becomes the message.
  - The other fields become attributes.
  - The level is read from `level`, `lvl`, `severity`, `loglevel` or `log.level`. Pino and bunyan numeric levels are understood: 10 trace … 60 fatal.
- **Plain lines** get their level from, in order:
  - A logfmt `level=`, `lvl=` or `severity=` pair.
  - A bracketed `[warn]`-style tag.
  - An upper-case level word near the start (`ERROR`, `WARN` …).
- **Level precedence:** the stream label wins, then structured metadata (`level`, `detected_level`, `severity`), then the line.
- **Structured metadata** becomes attributes.
- **Trace correlation:** `trace_id`, `traceID` or `traceId` and `span_id`, `spanID` or `spanId` link the log to its trace.
- **Rejections:** entries without a timestamp are rejected. If a stream's label selector can't be parsed, all of its entries are rejected.

## Zipkin

Point Zipkin reporters (Brave, Spring Boot, zipkin-go, Envoy …) at `/api/v2/spans`, or at `/zipkin/api/v2/spans` behind path-based proxies.

```properties
# Spring Boot (application.properties)
management.tracing.sampling.probability=1.0
management.zipkin.tracing.endpoint=https://opsvorn.example.com/api/v2/spans?api-key=<OPSVORN_INGEST_KEY>
```

**Formats.**

- JSON v2 span lists and proto3 `ListOfSpans` are accepted.
- Thrift and the v1 JSON format are not, and get `415`.

**Mapping.**

| Zipkin | Opsvorn span |
|---|---|
| `localEndpoint.serviceName` | service |
| `remoteEndpoint` | `peer.service`, `network.peer.address` and `network.peer.port` |
| Local IP and port | `network.local.address` and `network.local.port` |
| Kind `CLIENT`, `SERVER`, `PRODUCER`, `CONSUMER` | The matching span kind; otherwise `internal` |
| `timestamp` and `duration` (µs) | `startUs` and `durationUs` |
| The `error` tag | Status `error`, with the tag's text as the message |
| `otel.status_code` | Status |
| `deployment.environment.name`, `deployment.environment`, `env` | env |
| `service.version`, `version` | version |
| `host.name`, `hostname` | host |
| Other tags | Attributes |
| `http.method` (or `http.request.method`) with `http.route` | resource, e.g. `GET /orders/{id}` |
| Annotations | Span events |

**Shared spans.** In shared-span mode (B3 "join", Brave's default), a server reuses its client's span id.

- The server half gets a stable derived id instead, with the client span as its parent, so both halves appear in the trace.
- The derived span is marked `zipkin.shared: true`.
- Children of the server half sent in the same request are re-parented to it.

## StatsD / DogStatsD

The Opsvorn Agent receives StatsD and DogStatsD on UDP port 8125 of its machine, adds the metrics up and sends them over HTTPS.

- `OPSVORN_STATSD_PORT` changes the port. `OPSVORN_LISTEN_HOST=0.0.0.0` accepts packets from other hosts.
- StatsD has no authentication: keep the port on a private network.

```text
<name>:<value>[:<value>…]|<type>[|@<sample rate>][|#tag:value,tag2][|T<unix seconds>]
checkout.orders:1|c|#env:production,region:eu-west
checkout.latency:42|ms|@0.5
checkout.queue_depth:-3|g
```

Several metrics per datagram, separated by newlines, are accepted. Points are aggregated in memory and sent every 10 seconds:

| Type | Stored as |
|---|---|
| `c` counter | One `count` per series and window, scaled by `1 / sample rate` |
| `g` gauge | The last value in the window. A leading `+`/`-` adjusts the current value (Etsy semantics). |
| `ms` timer, `h` histogram | A `distribution` summary (count, sum, min, max) per window, plus percentile gauges such as `<name>.median` and `<name>.95percentile`. Percentiles come from a 2,048-value reservoir sample. |
| `d` distribution | A `distribution` summary per window |
| `s` set | A gauge holding the number of unique members in the window |
| `_sc` service check | A gauge `<name>.status` (0 ok … 3 unknown) |
| `_e` event | A change event on the [Events](events.md#dogstatsd-events) timeline and chart overlays (written at each flush, up to 1,000 per window) |

The agent sends the current window when it stops.

## Counters: cumulative → delta

Opsvorn stores counters as deltas: the increase within each interval. These cumulative inputs are converted per series:

- OTLP cumulative sums, histograms and summaries.
- Prometheus counters, histograms and summaries, from remote write and from scraping.

| Situation | Result |
|---|---|
| First point of a series | No delta, because the increase before it is unknown. If the point carries a start time within the last 5 minutes (a process that just started), the whole value is the increase. |
| Next points | The value minus the previous value |
| Reset: the start time changed or the value went down | The new raw value, the increase since the reset |
| A point not newer than the previous one | Dropped (duplicate or out of order) |
| No update for 2 hours | State is forgotten; the next point counts as a first point |

If storing a request fails, the conversion is rolled back. The retried request, or the next scrape, then yields the same increments instead of losing them.

The state lives in the memory of the instance that receives the data. After a restart, the first point of each series yields no delta again. Behind a load balancer, send each source to a single instance (for example with sticky routing), or use delta temporality in OTLP exporters.

## Usage, sources, retention and setup APIs

Usage is counted in memory per hour, signal and source and flushed to the `telemetry_usage` table every 30 s with an additive upsert, and again on shutdown. A failed flush keeps its counters for the next attempt.

- **Records:** metric samples, log events and spans. For OTLP metrics, the data points received; for remote write, the samples.
- **Bytes:** the uncompressed payload size.
- **Rejected:** records that were invalid or refused by storage.

All of these APIs are under `/api/v1` and use session or API key authentication.

| Endpoint | Role | Description |
|---|---|---|
| `GET /ingest-keys` | admin | List ingest keys: prefix, creator, last use. |
| `POST /ingest-keys` `{name}` | admin | Create a key. Returns `{key, token}`; the token is shown once. |
| `PATCH /ingest-keys/:id` `{name}` | admin | Rename a key. |
| `DELETE /ingest-keys/:id` | admin | Revoke a key. |
| `GET /telemetry/usage?from&to&step` | viewer | Usage series by signal and by source, plus totals. `from` and `to` are epoch ms or ISO dates; the default is the last 7 days and the maximum 400 days. `step` is a multiple of one hour and is chosen automatically when omitted. |
| `GET /telemetry/sources` | viewer | Per source: signals, last seen, records in the last hour and day, bytes and rejections in the last day. |
| `GET /telemetry/retention` | viewer | Retention in days per signal, the defaults and the `[min, max]` limits. |
| `PUT /telemetry/retention` | admin | Update retention: `metricsRawDays` (1–30), `metricsRollupDays` (1–800), `logsDays` (1–400), `spansDays` (1–400). Audited. |
| `GET /telemetry/setup` | viewer | What the setup guides need: base URL, endpoint paths, StatsD listener, limits and CORS origins. |
| `GET /telemetry/scrape-targets`, `GET /telemetry/scrape-targets/:id` | viewer | Scrape targets with their last status. |
| `POST /telemetry/scrape-targets`, `PATCH` and `DELETE /telemetry/scrape-targets/:id` | admin | Manage targets. Audited. |
| `POST /telemetry/scrape-targets/test` | admin | Fetch and parse once without storing anything. |
| `POST /telemetry/scrape-targets/:id/scrape` | responder | Scrape now. |

Changes to ingest keys, scrape targets and retention are written to the audit log.

## More sources

More protocols, cloud providers, platforms and the Opsvorn SDKs each have their own guide:

<!-- wire -->
- [OTLP/gRPC](../ingest/otlp-grpc.md): the gRPC listener for OpenTelemetry Collectors and SDKs, and the Jaeger sampling service.
- [Datadog APM](../ingest/datadog-apm.md): Datadog tracing libraries on the APM agent port, trace forwarding from a Datadog Agent and host metadata.
- [Fluent Bit and Fluentd](../ingest/fluent.md): the Fluent Forward listener for logs.
- [Sampling](../ingest/sampling.md): sampling weights, and the rates Opsvorn serves to tracers from **APM → Ingestion control**.

- [Syslog](../ingest/syslog.md): RFC 5424 and RFC 3164 over UDP, TCP and TLS, from rsyslog, syslog-ng and network devices
- [Splunk HEC](../ingest/splunk-hec.md): JSON, raw and metric events on `/services/collector`, from Fluent Bit, Vector, Logstash, the OpenTelemetry Collector and the Splunk logging libraries
- [Elasticsearch bulk API](../ingest/elasticsearch.md): `/elasticsearch/_bulk` for Filebeat and the other Beats, Logstash, Fluent Bit, Vector and Elasticsearch clients
- [InfluxDB line protocol](../ingest/influxdb.md): `/api/v2/write` and `/write` for Telegraf and InfluxDB clients
- [Graphite](../ingest/graphite.md): the plaintext protocol over TCP and UDP, with templates and tags, from collectd, carbon relays and statsd backends
- [Platform log drains](../ingest/platforms.md): Heroku, Vercel, Netlify and Cloudflare Logpush, with request metrics and deploy events

- [AWS](../ingest/aws.md): CloudWatch metrics from metric streams or polled accounts, CloudWatch Logs (Lambda, VPC flow logs, CloudTrail), EventBridge change events and CloudWatch alarms that page, delivered through Data Firehose, SNS and EventBridge.
- [AWS setup templates](../../deploy/aws/README.md): CloudFormation, Terraform and a CLI script that create the streams, log subscriptions, alarm topic, event rules and read-only polling role.

- [Google Cloud](../ingest/gcp.md): Cloud Logging through Pub/Sub push, Cloud Build and Cloud Deploy changes, Cloud Monitoring alerts, and a poller for Cloud Monitoring metrics and Compute Engine VMs.
- [Microsoft Azure](../ingest/azure.md): resource logs, the Activity Log and Application Insights through an Event Hub forwarder, Event Grid changes, Azure Monitor alerts, and a poller for platform metrics and VMs.

- [Opsvorn SDK for Node.js](../ingest/sdk-node.md): a zero-dependency SDK (`@opsvorn/sdk-node`), downloaded from your Opsvorn server, that sends traces, logs, errors, custom metrics and runtime metrics over OTLP/HTTP.
- [Continuous profiler](profiling.md): profiles from Datadog profilers (through the Agent), Pyroscope SDKs, pprof, folded stacks and Node `.cpuprofile` files.

- [Python SDK](../ingest/sdk-python.md): `opsvorn_sdk` and `opsvorn-run` for traces, logs, metrics, errors with local variables, runtime metrics and profiles from Python 3.9+ apps.

<!-- devtools -->

- [Dev tools](../ingest/devtools.md): GitHub, GitLab and Bitbucket Cloud; Jenkins, CircleCI, Buildkite, Argo CD and Flux; LaunchDarkly, Unleash, Flagsmith, GrowthBook, ConfigCat and Split webhooks; the GitHub Action, the deployment, pipeline and JUnit intake API, the Datadog-compatible CI and DORA API, and pipeline runs read from OpenTelemetry CI/CD spans.
- [Delivery](delivery.md): deployments, lead time, change failures and the four DORA metrics.
- [CI Visibility](ci.md): pipeline runs, jobs, test results, flaky tests and their traces and metrics.

<!-- kubernetes -->
- [Kubernetes with the Opsvorn chart](../ingest/kubernetes.md#helm): one `helm install` (or `kubectl apply`) runs two OpenTelemetry Collectors that send nodes, workloads, pods, containers, Kubernetes events, container logs, metrics and application traces, shown under Infrastructure → Kubernetes.
- [Kubernetes through an OpenTelemetry Collector you already run](../ingest/kubernetes.md#an-opentelemetry-collector-you-already-run): the receivers, processors and the extra `/k8s/otlp` exporter to add.
- [Kubernetes through a Datadog Agent you already run](../ingest/kubernetes.md#a-datadog-agent-you-already-run): Datadog chart values that point the Agent at Opsvorn; objects are derived from its metrics.
- [OpenTelemetry Operator](../ingest/kubernetes.md#opentelemetry-operator): auto-instrumentation for pods, sending to the chart's node collector.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `OPSVORN_BASE_URL` | `http://localhost:<port>` | Public URL shown in the setup guides. Intake endpoints live at its root. |
| `OPSVORN_INTAKE_MAX_BODY_MB` | `16` | Largest request body as sent (1–256). |
| `OPSVORN_INTAKE_MAX_DECOMPRESSED_MB` | `64` | Largest body after decompression (1–1024; at least the body limit). |
| `OPSVORN_INTAKE_CORS_ORIGINS` | empty | Comma-separated browser origins allowed to post to the OTLP, log and Zipkin endpoints, or `*`. |
| `OPSVORN_STATSD_PORT` | unset (off) | UDP port of the StatsD/DogStatsD listener, e.g. `8125`. |
| `OPSVORN_STATSD_HOST` | `127.0.0.1` | Bind address of the listener. |
| `OPSVORN_STATSD_FLUSH_SECONDS` | `10` | Aggregation window (1–300 s). |
| `OPSVORN_STATSD_RELATIVE_GAUGES` | `true` | `false` treats `+n`/`-n` gauge values as absolute (DogStatsD semantics). |
| `OPSVORN_STATSD_PERCENTILES` | `0.5,0.95` | Percentile gauges for timers and histograms (up to 10; empty for none). |
| `OPSVORN_SCRAPE_MAX_MB` | `32` | Largest scrape response (1–512). |
| `OPSVORN_SCRAPE_SAMPLE_LIMIT` | `200000` | Samples kept per scrape (100–5,000,000). |
| `OPSVORN_SCRAPE_CONCURRENCY` | `8` | Targets scraped in parallel (1–64). |

## Limitations

- **Datadog:** Agent payloads compressed with zstd need Node.js 22.15+ on the Opsvorn server; otherwise configure the zlib/gzip compressors as shown above. Traces and host metadata are the exception: Opsvorn decodes their zstd on any Node.js version (see [Datadog APM](../ingest/datadog-apm.md#3-or-forward-traces-from-a-datadog-agent)).
- **Prometheus remote write:**
  - 2.0 and the Mimir-style `/api/v1/push` path are not supported.
  - Classic histograms arrive as separate `_bucket`, `_count` and `_sum` counters, because senders shard a histogram's series across requests. Native histograms become distributions.
- **Zipkin:** v1 and Thrift are not supported. Shared-span re-parenting only applies to children sent in the same request.
- **Counter state:** cumulative → delta state is per instance and in memory (see [Counters](#counters-cumulative--delta)).
- **Prometheus scrape:** targets on private networks are allowed, since only admins can configure targets. There is no option to skip TLS verification.
- **Scrape header encryption:** headers are encrypted with the instance secret; changing the secret makes stored sensitive headers unreadable until they are re-entered.
- **StatsD:** points carry the host only when a `host` tag or service-check `h:` field provides it.
