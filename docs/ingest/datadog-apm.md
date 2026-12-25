# Datadog tracing libraries and Agent

Opsvorn speaks the Datadog Agent's APM protocols, so you can keep your `dd-trace` instrumentation and your Datadog Agents:

- **Tracing libraries** (dd-trace for Node.js, Python, Java, Go, .NET, Ruby and PHP) send traces to the [Opsvorn Agent](../telemetry/ingest.md#opsvorn-agent) on their machine. It answers on the usual port, 8126, and forwards them over HTTPS, so most services need no change. Python's ddtrace can also send to `/datadog/<key>` directly.
- **Datadog Agents** forward the traces they keep, their APM stats and their host metadata to Opsvorn. Opsvorn can be an additional endpoint ("dual shipping") or the Agent's only destination.
- Sampling decisions are honoured and weighted, so APM request and error counts stay accurate. Tracers fetch per-service rates from **APM → Ingestion control** (see [Sampling](sampling.md)).

Spans get the usage source `datadog`. Metrics, logs and service checks from the Agent use the routes described in [Datadog Agent and API](../telemetry/ingest.md#datadog-agent-and-api).

## Choose a path

| Path | Use it when | What reaches Opsvorn |
|---|---|---|
| Tracers → Opsvorn Agent, port 8126 | You run no Datadog Agent | Every trace. Opsvorn counts them all in trace metrics and stores the ones the tracer's sampler kept. |
| Tracers → `/datadog/<key>` over HTTPS | Python services on a machine without an agent | The same as through the agent |
| Datadog Agent → Opsvorn | You already run Datadog Agents, or you want sampling done next to your apps | The traces the Agent keeps, weighted by its sampling rates, plus host metadata |

Tracers send every trace to their agent, including the ones their sampler drops. The Opsvorn Agent forwards them all, because Opsvorn counts every request. A Datadog Agent drops those traces before they leave the machine.

## Set up

### 1. Turn on the APM agent port

Skip this step if you use the Opsvorn Agent, Python over HTTPS, or a Datadog Agent. Hosted workspaces are reachable over HTTPS only, so this listener isn't available there. It is meant for development and for setups where Opsvorn runs in the same network.

The port stays off until you set it. Configure it with environment variables on the Opsvorn server:

| Variable | Default | Meaning |
|---|---|---|
| `OPSVORN_APM_AGENT_PORT` | off | Port to listen on, usually `8126`. If a Datadog Agent runs on the same machine, it already holds 8126, so pick another port. |
| `OPSVORN_APM_AGENT_HOST` | `127.0.0.1` | Address to bind. Use `0.0.0.0` to accept other machines, which needs a key or `OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED`. |
| `OPSVORN_APM_AGENT_KEY` | | Ingest key for the port's traffic (see Authentication). Required when the port is bound beyond loopback. |
| `OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED` | `false` | `true` lets the port run beyond loopback without a key. Anyone who can reach it can then send traces. |
| `OPSVORN_APM_AGENT_ALLOW_CIDRS` | | Comma-separated IP addresses and CIDR ranges allowed to connect, e.g. `10.0.0.0/8,fd00::/8`. When unset, every client is allowed. |
| `OPSVORN_APM_AGENT_MAX_CONNECTIONS` | `1024` | Concurrent connections (1–100000) |
| `OPSVORN_APM_ERROR_TPS` | `10` | Traces with errors that Opsvorn stores per second, per service and environment, when the tracer's sampler dropped them (0 turns this off; at most 10000). Applies on both ports. |

The port shares the main port's body limits: `OPSVORN_INTAKE_MAX_BODY_MB` (16) and `OPSVORN_INTAKE_MAX_DECOMPRESSED_MB` (64). Numbers outside their range fall back to the default.

At startup, the server logs `APM agent port listening on http://<host>:<port>`, followed by the ingest key the traffic counts against, or `keyless`. When the port is bound beyond loopback, the server also warns in two cases:

- the port accepts traces without credentials (`OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED=true`)
- the port has a key but no `OPSVORN_APM_AGENT_ALLOW_CIDRS` allow-list, so every client that can reach it sends under that key

Startup problems, such as a port already in use, a rejected key or a public bind without a key, are logged. They are also reported by `GET /api/v1/telemetry/setup` (`listeners.apmAgent`) and shown in the **Datadog tracing libraries** guide under **Data sources → Get started**.

```sh
OPSVORN_APM_AGENT_PORT=8126 OPSVORN_APM_AGENT_HOST=0.0.0.0 \
OPSVORN_APM_AGENT_KEY=<OPSVORN_INGEST_KEY> OPSVORN_APM_AGENT_ALLOW_CIDRS=10.0.0.0/8 \
pnpm start
```

With Docker, also publish the port (`-p 8126:8126`).

### 2. Point your tracers at Opsvorn

The **Datadog tracing libraries** guide in the app fills in these snippets with your host, your port and an ingest key.

**Every tracing library** reads these variables:

```sh
export DD_AGENT_HOST="opsvorn.example.com"
export DD_TRACE_AGENT_PORT="8126"
export DD_SERVICE="checkout"
export DD_ENV="production"
export DD_VERSION="1.0.0"
export DD_LOGS_INJECTION="true"
export DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED="true"
```

`DD_LOGS_INJECTION` and `DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED` make logs carry the full trace id, so they link to their traces. dd-trace-js logs 128-bit ids by default.

**Node.js.** dd-trace-js ignores the path of `DD_TRACE_AGENT_URL`, so Node.js services need the APM agent port.

```sh
npm install dd-trace

export DD_TRACE_AGENT_URL="http://127.0.0.1:8126"
export DD_SERVICE="checkout" DD_ENV="production" DD_VERSION="1.0.0"
export DD_LOGS_INJECTION="true"
node --require dd-trace/init app.js
```

**Python.** ddtrace keeps the URL path, so Python services can send straight to the main port, with the key in the URL. They need no agent port.

```sh
pip install ddtrace

export DD_TRACE_AGENT_URL="https://opsvorn.example.com/datadog/<OPSVORN_INGEST_KEY>"
export DD_SERVICE="checkout" DD_ENV="production" DD_VERSION="1.0.0"
export DD_LOGS_INJECTION="true"
export DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED="true"
ddtrace-run python app.py
```

The key is part of the URL, so use HTTPS and keep it out of proxy access logs. Opsvorn's own error logs show only the route pattern. ddtrace sends its instrumentation telemetry to `/telemetry/proxy/…` without the path, which fails harmlessly with 404 on the main port. Set `DD_INSTRUMENTATION_TELEMETRY_ENABLED=false` to stop it.

**Java.**

```sh
curl -Lo dd-java-agent.jar https://dtdg.co/latest-java-tracer

java -javaagent:./dd-java-agent.jar \
  -Ddd.agent.host=opsvorn.example.com -Ddd.trace.agent.port=8126 \
  -Ddd.service=checkout -Ddd.env=production -Ddd.version=1.0.0 \
  -Ddd.logs.injection=true \
  -jar app.jar
```

**Go, .NET, Ruby and PHP** read `DD_AGENT_HOST` and `DD_TRACE_AGENT_PORT` from the first snippet.

**Runtime metrics.** `DD_RUNTIME_METRICS_ENABLED=true` sends DogStatsD packets over UDP. Opsvorn's [StatsD listener](../telemetry/ingest.md#statsd--dogstatsd) receives them: point `DD_DOGSTATSD_PORT` at `OPSVORN_STATSD_PORT` when it isn't 8125. Tracers that send DogStatsD over HTTP (`/dogstatsd/v2/proxy`) reach the same aggregation through the agent port.

### 3. Or forward traces from a Datadog Agent

The **Datadog dual shipping** guide in the app fills in these snippets with your URL and an ingest key. They keep your Datadog `api_key` and `site` and add Opsvorn as a second destination. Restart the Agent afterwards.

```yaml
# /etc/datadog-agent/datadog.yaml
additional_endpoints:
  "https://opsvorn.example.com":
    - <OPSVORN_INGEST_KEY>
serializer_compressor_kind: zlib

apm_config:
  enabled: true
  additional_endpoints:
    "https://opsvorn.example.com":
      - <OPSVORN_INGEST_KEY>

logs_enabled: true
logs_config:
  force_use_http: true
  compression_kind: gzip
  additional_endpoints:
    - api_key: <OPSVORN_INGEST_KEY>
      Host: opsvorn.example.com
      Port: 443
      use_ssl: true
      is_reliable: true
```

With Docker, pass the same settings as environment variables:

```sh
docker run -d --name datadog-agent \
  -e DD_API_KEY="<DATADOG_API_KEY>" \
  -e DD_SITE="datadoghq.com" \
  -e DD_ADDITIONAL_ENDPOINTS='{"https://opsvorn.example.com": ["<OPSVORN_INGEST_KEY>"]}' \
  -e DD_SERIALIZER_COMPRESSOR_KIND=zlib \
  -e DD_APM_ENABLED=true \
  -e DD_APM_ADDITIONAL_ENDPOINTS='{"https://opsvorn.example.com": ["<OPSVORN_INGEST_KEY>"]}' \
  -e DD_LOGS_ENABLED=true \
  -e DD_LOGS_CONFIG_CONTAINER_COLLECT_ALL=true \
  -e DD_LOGS_CONFIG_FORCE_USE_HTTP=true \
  -e DD_LOGS_CONFIG_COMPRESSION_KIND=gzip \
  -e DD_LOGS_CONFIG_ADDITIONAL_ENDPOINTS='[{"api_key": "<OPSVORN_INGEST_KEY>", "Host": "opsvorn.example.com", "Port": 443, "use_ssl": true, "is_reliable": true}]' \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -v /proc/:/host/proc/:ro \
  -v /sys/fs/cgroup/:/host/sys/fs/cgroup:ro \
  gcr.io/datadoghq/agent:7
```

On Kubernetes, the guide's **Helm** tab sets the same variables in the `datadog/datadog` chart's `datadog.env`.

**Opsvorn as the only destination.** Use the `datadog.yaml` from [Datadog Agent and API](../telemetry/ingest.md#datadog-agent-and-api), with an Opsvorn ingest key as `api_key`. The trace-agent doesn't follow `dd_url`, so give it Opsvorn's URL as well:

```yaml
apm_config:
  enabled: true
  apm_dd_url: https://opsvorn.example.com
```

In both cases the trace-agent posts to `/api/v0.2/traces` and `/api/v0.2/stats`, with the key in its `DD-Api-Key` header.

Compression:

- Traces and host metadata are decoded whatever the Agent's compression, gzip or zstd, on every Node.js version.
- Metric series need `serializer_compressor_kind: zlib` and logs need `compression_kind: gzip`, unless the Opsvorn server runs Node.js 22.15 or later.

### 4. Check that traces arrive

- Open **APM → Services** and look for the service you configured. Traces show up within seconds of the tracer's next flush.
- `curl http://opsvorn.example.com:8126/info` returns the agent document, with `"version": "opsvorn-…"`. On the main port, use `curl https://opsvorn.example.com/datadog/<OPSVORN_INGEST_KEY>/info`.
- Under **Data sources → Get started**, the guide is marked live and `datadog` appears in the volume counts.
- With a Datadog Agent, its host appears under **Infrastructure** after the Agent's first metadata report, with its OS, CPU, memory and Agent version.

## Reference

### Tracer endpoints

The APM agent port serves these at the root. The main port serves them under `/datadog/<key>`.

| Method and path | Behaviour | Reply |
|---|---|---|
| `PUT` or `POST /v0.3/traces` | A list of traces, in msgpack or JSON | `200`, `OK` |
| `PUT` or `POST /v0.4/traces` | A list of traces, in msgpack or JSON | `200`, `{"rate_by_service": {…}}` |
| `PUT` or `POST /v0.5/traces` | msgpack with a string table | `200`, `{"rate_by_service": {…}}` |
| `PUT` or `POST /v0.7/traces` | A msgpack `TracerPayload` | `200`, `{"rate_by_service": {…}}` |
| `GET /info` | The agent's capabilities (see below) | `200`, JSON |
| `PUT` or `POST /v0.6/stats` | Stats computed by the tracer: counted, not stored | `200`, `OK` |
| `POST /dogstatsd/v1/proxy`, `/dogstatsd/v2/proxy` | DogStatsD lines, aggregated with the StatsD listener's metrics | `200` |
| `POST /telemetry/proxy/*` | The tracer's instrumentation telemetry: dropped | `202`, `{}` |
| `PUT` or `POST /v0.3/services`, `/v0.4/services` | Service metadata from tracers older than 2019: dropped | `200`, `OK` |
| `GET` or `POST /v0.7/config` | Remote configuration isn't available | `404` |
| `GET /sampling?service=<name>&env=<env>` | Jaeger remote sampling (see [Sampling](sampling.md#serving-rates-to-clients)) | `200`, `304` or `404` |
| `POST /profiling/v1/input` | Profiler uploads (multipart pprof), stored like [Datadog profiler uploads](../telemetry/profiling.md#datadog-profilers-through-the-datadog-agent) | `202`, `{}` or `{"warnings": […]}` |
| `POST /v0.1/pipeline_stats` | Data Streams pathway stats (gzip msgpack) | `202`, `{}` |

With `DD_PROFILING_ENABLED=true`, a tracer pointed at the agent port uploads its profiles there too: no Datadog Agent is needed. `/info` lists every endpoint the port serves.

Trace payloads:

- `/v0.3` and `/v0.4` are read as JSON when the `Content-Type` says JSON, or when it doesn't say msgpack and the body looks like JSON. Otherwise they are read as msgpack.
- 64-bit ids and timestamps stay exact in JSON too.
- msgpack nests at most 32 levels deep.
- A body may be compressed with `gzip`, `deflate` or `zstd`. A zstd body is recognised even without a `Content-Encoding` header.

The `rate_by_service` reply and the `Datadog-Rates-Payload-Version` header are described under Sampling and weights below.

### Agent endpoints

The main port serves these for Datadog Agents, keyed like the rest of the intake:

| Method and path | Sent by | Behaviour | Reply |
|---|---|---|---|
| `POST /api/v0.2/traces` | trace-agent | The `AgentPayload` protobuf: every chunk is stored and weighted | `202`, `{}` |
| `POST /api/v0.2/stats` | trace-agent | APM stats in msgpack: counted, not stored | `202`, `{}` |
| `POST /intake` | Agent | The host metadata payload, every 30 minutes: updates the host inventory | `202`, `{}` |
| `POST /api/v1/metadata` | Agent | Host and Agent inventories: updates the host inventory | `202`, `{}` |
| `POST /api/v2/host_metadata` | Agent | Like `/intake` | `202`, `{}` |
| `POST /api/v1/check_run` | Agent | Service checks. `datadog.agent.up` keeps the Agent's host up between metadata reports. | `202`, `{}` |

Newer Agents can send tracer payloads in the indexed format (trace API v1.0). Opsvorn doesn't read it yet: those payloads count as rejected in the usage figures, and the server logs a warning at most every 10 minutes.

### Authentication

**APM agent port.** Tracers send no credentials.

- With `OPSVORN_APM_AGENT_KEY` set, the port checks that key on every request. Revoking the key stops the port's intake, with `403` and the reason. The key's **Last used** reflects the port's traffic.
- Without a key, the port accepts traces only on loopback, unless `OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED=true`.
- When `OPSVORN_APM_AGENT_ALLOW_CIDRS` is set, other clients get `403` (`This client address is not allowed to use the APM agent port`).
- The port serves plain HTTP, like the Datadog Agent. Keep it on a private network, or send Python services to the main port over HTTPS.

**Main port.** Each request uses the first key it finds:

1. A key header: `DD-API-KEY`, `X-Opsvorn-Key` or `X-API-Key`
2. `Authorization` (`Bearer`, `Basic` or `ApiKey`)
3. A query parameter: `api-key`, `api_key`, `dd-api-key` or `apikey`
4. The path, as in `/datadog/<key>/v0.4/traces`

A missing key gets `401`, and a wrong or revoked key gets `401` or `403`. The Agent sends its key in `DD-Api-Key`. Tracers rely on the path.

### What `/info` tells tracers

| Field | Value | Effect |
|---|---|---|
| `endpoints` | The trace endpoints, `/telemetry/proxy/`, `/dogstatsd/v2/proxy` and `/info` | `/v0.6/stats` is left out on purpose, so tracers don't compute stats and then drop sampled-out traces themselves. |
| `client_drop_p0s` | `false` | Tracers send every trace, including those their sampler drops, so Opsvorn counts them in trace metrics. |
| `span_events` | `true` | Tracers send span events natively. |
| `span_meta_structs` | `true` | Tracers may send `meta_struct`. Opsvorn accepts it and doesn't read it. |
| `config.statsd_port` | `OPSVORN_STATSD_PORT`, or 0 when the StatsD listener is off | Where tracers send runtime metrics |
| `version` | `opsvorn-<version>` | |

dd-trace-js polls `/v0.7/config` whatever `/info` says, and gets `404`. Set `DD_REMOTE_CONFIGURATION_ENABLED=false` to stop it.

### Sampling and weights

**Tracers** (agent port and `/datadog/<key>`) send every trace:

- Every trace counts in trace metrics: request, error and latency figures, the service map, the service catalog and error tracking.
- Traces with priority 0 or below, and traces the tracer marks as dropped, aren't stored. There are two exceptions:
  - Up to `OPSVORN_APM_ERROR_TPS` traces with an error are stored per second, for each service and environment. This works like the Datadog Agent's error sampler.
  - Spans chosen by single-span sampling (`_dd.span_sampling.mechanism`) are stored.
- So the trace explorer and span analytics show the stored traces, like Datadog's indexed spans, while trace metrics stay exact.
- A trace that a tracer pre-sampled (`_sample_rate`, `_dd1.sr.rapre`) stands for 1 / rate traces, since the others were never sent.

**A Datadog Agent** sends only the traces it kept, so Opsvorn stores every chunk and weighs it by the rate that kept it. These rates are read from the chunk's root span:

| Kept by | Rate |
|---|---|
| A manual keep (priority 2 or more) | 1 |
| A sampling rule | `_dd.rule_psr` × `_dd.limit_psr` |
| The Agent's priority sampler | `_dd.agent_psr` |
| A trace without a priority | `_dd.no_p_sr` |
| The error sampler, or any error trace | p + (1 − p) × e, where p is the priority rate and e is the error sampler's rate (`_dd.errors_sr`). Opsvorn remembers e for 5 minutes per service and environment, so error traces aren't counted twice, whichever sampler kept them. |
| The rare sampler, or single-span sampling | 1 |

The result is multiplied by the pre-sampling rates (`_sample_rate`, `_dd1.sr.rapre`). Opsvorn doesn't use the Agent's APM stats, because it computes trace metrics from spans, so counts on this path are estimates. The Agent's environment and hostname fill in spans that carry none.

**Serving rates.** Every `/v0.4`, `/v0.5` and `/v0.7` reply carries `rate_by_service`: the sampling rates from **APM → Ingestion control**. Tracers apply them to new traces that no tracer-side rule matches.

- `service:,env:` is the default rate. `service:<name>,env:<env>` entries follow, but only where the rate differs from the default.
- The entries cover up to 5,000 service and environment pairs: those seen in the last hour, and those that a rule or an adaptive target names exactly.
- A tracer that sends `Datadog-Rates-Payload-Version` gets the current version in the same header, and `{}` as the body while its rates are current.
- A change made in the app reaches the tracers on that Opsvorn instance with their next upload. Other instances pick it up within 10 seconds.
- Tracer-side settings win: `DD_TRACE_SAMPLE_RATE` and `DD_TRACE_SAMPLING_RULES` take precedence over the served rates.
- Tracers behind a Datadog Agent get the Agent's own rates (`DD_APM_TARGET_TPS` and its other sampling settings), not Opsvorn's.

See [Sampling](sampling.md) for rules, adaptive targets and how weights feed APM figures.

### Span mapping

| Datadog | Opsvorn |
|---|---|
| `trace_id`, with the high 64 bits from `_dd.p.tid` | trace id (32 hex digits) |
| `span_id`, `parent_id` | span id and parent span id |
| `service` | service. Empty becomes `unknown_service`. |
| `name` | span name. Empty becomes `span`. |
| `resource` | resource. When it is empty, equal to the name or a bare HTTP method, Opsvorn derives the resource from the attributes. A raw SQL statement moves to `db.statement` and is obfuscated. |
| `start`, `duration` | start and end time, in nanoseconds |
| `error` (non-zero) | status `error`, with the message from `error.message` or `error.msg`, and an `exception` event with `exception.type` (from `error.type` or `error.kind`), the message and `error.stack` |
| `meta["span.kind"]`, else `type` | kind: `web` and `serverless` → server; `queue` and `worker` → consumer; `http`, `grpc`, `sql`, `db`, `redis`, `mongodb`, `elasticsearch`, `cache`, `aws` and other client types → client; anything else → internal |
| `type` | the attribute `span.type` |
| `meta`, `metrics` | attributes, clipped to 32,768 characters. `process_id` is dropped. |
| `meta.env`, else the payload's, else the Agent's | environment |
| `meta.version`, else the payload's app version | service version |
| `meta._dd.hostname`, else the payload's hostname, else the Agent's host | host. For tracers on the agent port's loopback, the host defaults to the Opsvorn machine. |
| span events and span links, native or as `events` and `_dd.span_links` JSON in `meta` | events and links. A link's `tracestate` becomes `w3c.tracestate`. |
| the chunk's `origin` | the attribute `_dd.origin` |

Resource attributes:

- `telemetry.sdk.name` is `datadog`.
- `telemetry.sdk.language` comes from the `Datadog-Meta-Lang` header or the payload, normalized: `javascript` → `nodejs`, `.net` → `dotnet`, `golang` → `go`, `jvm` → `java` and `c++` → `cpp`.
- `telemetry.sdk.version` comes from the tracer version, and `process.runtime.version` and `process.runtime.name` from the language version and interpreter.
- `container.id` comes from `Datadog-Container-ID` or the payload, `service.instance.id` from the runtime id, and `process.pid` from `process_id`.

Opsvorn adds OpenTelemetry names next to Datadog's, when the OpenTelemetry attribute is absent:

| Datadog | OpenTelemetry |
|---|---|
| `http.status_code`, `http.method` (uppercased), `http.url`, `http.useragent` | `http.response.status_code`, `http.request.method`, `url.full`, `user_agent.original` |
| `http.client_ip`, `network.client.ip` | `client.address` |
| `db.system` or `db.type`, `db.name` or `db.instance` | `db.system` (`postgres` → `postgresql`; `sqlserver` → `mssql`), `db.namespace` |
| `out.host`, `peer.hostname`, `network.destination.name`; `out.port`, `network.destination.port` | `server.address`, `server.port` |
| `grpc.method.service`, `grpc.method.name`, `grpc.status.code` on spans of type `grpc` | `rpc.system` (`grpc`), `rpc.service`, `rpc.method`, `rpc.grpc.status_code` |
| `kafka.topic`; `messaging.destination` | `messaging.system` (`kafka`) and `messaging.destination.name`; `messaging.destination.name` |

A span without `trace_id`, `span_id` or a start time is rejected and counted in the usage figures. The rest of the payload is stored, and the tracer still gets `200`, since tracers don't read partial errors.

**Dropped:** `meta_struct`, chunk and payload tags other than `_dd.p.tid`, APM stats (counted only), tracer telemetry, legacy service metadata and remote configuration.

### Host metadata

Agent metadata updates hosts under **Infrastructure**, with the source `datadog-agent`. The API key inside the payload is never read. Each metadata route accepts both kinds of payload:

| Host field | Host payload (the Agent's `/intake`) | Inventory payload (`/api/v1/metadata`) |
|---|---|---|
| name | `internalHostname`, else `meta.hostname`, else `meta.socket-hostname` | `hostname` |
| OS | the distribution from `systemStats` (e.g. `Ubuntu 22.04`), else the platform's OS | `os_version` |
| platform, architecture, kernel | `os`, `machine`, `kernel_release` (`amd64` → `x64`, `aarch64` → `arm64`, `windows` → `win32`) | `kernel_name`, `cpu_architecture`, `kernel_release` |
| CPU | logical processors (else cores) and model | `cpu_logical_processors` or `cpu_cores`, `cpu_model` |
| memory | total memory | `memory_total_kb` |
| IP addresses | IPv4 and IPv6 addresses of the interfaces, and `public-ipv4`. Link-local addresses are skipped. | `ip_address`, `ipv6_address` |
| Agent version | `agentVersion` | `agent_version` |
| tags | every host-tag group | |
| cluster | `meta.cluster-name` | |
| cloud | AWS when the payload has an instance id; GCP from the `google cloud platform` host tags. The region and instance type come from the tags. | `cloud_provider`, `instance-type` |

An inventory payload that only describes the Agent (`agent_metadata`) updates the Agent version.

The Agent sends metadata every 30 minutes. Its `datadog.agent.up` service check keeps the host up in between: Opsvorn records it at most once a minute per host.

### Limits and errors

| Status | When |
|---|---|
| `400` | Malformed msgpack, JSON or protobuf (`Invalid payload: …`), or a body that can't be decompressed |
| `401`, `403` | No key, a wrong or revoked key, or a client outside the allow-list |
| `404` | An unknown path on the agent port (`<METHOD> <path> is not an endpoint of the Opsvorn APM agent port`), or `/v0.7/config` |
| `413` | A body larger than `OPSVORN_INTAKE_MAX_BODY_MB`, or larger than `OPSVORN_INTAKE_MAX_DECOMPRESSED_MB` once decompressed |
| `415` | An unsupported `Content-Encoding`, or a zstd body that needs a dictionary |
| `503` | Storage is unavailable. The reply carries `Retry-After: 30`, and tracers retry. |
| `500` | An unexpected server error. Only the route pattern is logged, never a key from the URL. |

Errors are JSON: `{"error": "…"}`. Tracers keep connections open between flushes: the agent port closes idle connections after 30 seconds and requests that last longer than 120 seconds.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The tracer logs `connect ECONNREFUSED` or `Failed to send traces` | The agent port is off, still bound to `127.0.0.1`, or blocked by a firewall. Check `GET /api/v1/telemetry/setup` and `OPSVORN_APM_AGENT_HOST`. |
| The port doesn't start: `The APM agent port binds to 0.0.0.0, beyond this machine` | Set `OPSVORN_APM_AGENT_KEY` to an ingest key, or `OPSVORN_APM_AGENT_ALLOW_UNAUTHENTICATED=true`. |
| `403 The APM agent port's key (OPSVORN_APM_AGENT_KEY) is not valid` | The key was revoked. Create a new key, set it and restart Opsvorn. |
| Node.js traces get `404` on the main port | dd-trace-js drops the `/datadog/<key>` path. Use the APM agent port. |
| Python logs 404 for `/telemetry/proxy/api/v2/apmtelemetry` | ddtrace sends telemetry without the URL path. Set `DD_INSTRUMENTATION_TELEMETRY_ENABLED=false`. |
| Counts look right but the trace explorer has fewer traces | Expected: Opsvorn counts every trace and stores the ones the sampler kept. Check the rules under **APM → Ingestion control**. |
| A sampling rule in Opsvorn has no effect | Tracer-side `DD_TRACE_SAMPLE_RATE` or `DD_TRACE_SAMPLING_RULES` take precedence, or the tracer reports to a Datadog Agent, which serves its own rates. |
| The Agent's hosts never appear under Infrastructure | The Agent sends metadata to its main endpoint and to `additional_endpoints`. Check the key, and wait for its first metadata report. |
| The server logs `tracer payloads use the indexed format (trace API v1.0)` | The Agent sends the newer indexed trace format, which Opsvorn doesn't read yet. Turn that Agent feature off. |

### Measured throughput

Thirty sequential `/v0.4/traces` requests of 2,000 spans each, in msgpack, went through the main port's request handling (in process, without a network). Opsvorn stored **2,021 spans/s**, measured end to end into the span store. Decoding alone runs at 32–38 MB/s for a 10,000-span v0.4 payload.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while other build agents were running. Treat the figures as lower bounds.

### What was tested

- **Tested against Opsvorn:**
  - dd-trace-js 5.139.0 on Node.js 20.20.0, live against the agent port, and its recorded v0.3, v0.4 and v0.5 payloads
  - ddtrace 4.17.3 on CPython 3.13.11, live against `/datadog/<key>` on the main port, and its recorded v0.4 and v0.5 payloads
  - `AgentPayload` and stats payloads built from the Datadog Agent's protobuf definitions, including a zstd-compressed `AgentPayload`, plus Agent host metadata and `datadog.agent.up` service checks
  - `rate_by_service` and its version header, the error keeper, single-span sampling, the allow-list, revoked keys, body limits and every error above
- **Not run against Opsvorn (expected to work):** a running Datadog Agent, and the Java, Go, .NET, Ruby and PHP tracers. They use the same payload formats as the clients above.

## Try it locally

```sh
pnpm build
PORT=4004 pnpm --filter @opsvorn/server exec tsx scripts/dev-wire.ts
```

Run `pnpm build` once, so the server can serve the web UI. The script starts Opsvorn in memory with the APM agent port on `127.0.0.1:14104` (override it with `OPSVORN_APM_AGENT_PORT`). It loads an hour of history, then sends live traffic every 5 seconds from three Datadog-instrumented services:

- `storefront-api` (dd-trace-js): uploads `/v0.4/traces` to the agent port and follows the `rate_by_service` it gets back, a 25% rule. It also sends the traces its sampler drops.
- `billing-worker` (ddtrace): uploads `/v0.5/traces` to `/datadog/<key>` on the main port, with an ingest key named `billing-worker tracer`. An adaptive rule targets 1 trace/s.
- `ledger-svc` (dd-trace-go behind a Datadog Agent): the Agent drops priority-0 traces, its error sampler keeps errors, and it forwards the rest to `/api/v0.2/traces`. It also sends host metadata to `/intake` and its `datadog.agent.up` check.

Sign in as `dev@example.com` / `opsvorn-dev-pass`. Nothing is written to disk.
