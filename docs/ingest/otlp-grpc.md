# OTLP over gRPC

## Through the agent (recommended)

The [Opsvorn Agent](../telemetry/ingest.md#opsvorn-agent) answers OTLP/gRPC on port 4317 of its machine and forwards traces, metrics and logs to your workspace over HTTPS. Programs need no key:

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:4317"
export OTEL_EXPORTER_OTLP_PROTOCOL="grpc"
```

`OPSVORN_GRPC_PORT` changes the port, and `OPSVORN_LISTEN_HOST` lets other machines use it. Programs that can use OTLP over HTTP need no agent: see [OpenTelemetry](../telemetry/ingest.md#opentelemetry-otlphttp).

## The server's own listener

Hosted workspaces are reachable over HTTPS only, so this listener isn't available there. It is meant for development and for setups where Opsvorn runs in the same network.

Opsvorn can also run its own OTLP/gRPC listener. OTLP/gRPC is the protocol that the OpenTelemetry Collector's `otlp` exporter and every OpenTelemetry SDK use by default, on port 4317. Traces, metrics and logs take the same path as [OTLP/HTTP](../telemetry/ingest.md#opentelemetry-otlphttp):

- the same field mapping, per-record validation and usage accounting (source `otlp`)
- sampled spans are weighted from their `tracestate` or sampler attributes, so request counts stay accurate (see [Sampling](sampling.md))

The same port also answers gRPC health checks (`grpc.health.v1`) and Jaeger remote sampling (`jaeger.api_v2.SamplingManager`). Remote sampling serves the rates set under **APM → Ingestion control**.

## Set up

### 1. Turn on the listener

The listener stays off until you set a port. Configure it with environment variables on the Opsvorn server:

| Variable | Default | Meaning |
|---|---|---|
| `OPSVORN_OTLP_GRPC_PORT` | off | Port to listen on, usually `4317` |
| `OPSVORN_OTLP_GRPC_HOST` | `127.0.0.1` | Address to bind. Use `0.0.0.0` to accept other machines. |
| `OPSVORN_OTLP_GRPC_TLS_CERT`, `OPSVORN_OTLP_GRPC_TLS_KEY` | | PEM certificate (chain) and key files. With both set, the port serves TLS. Without them, it serves cleartext HTTP/2 (h2c). |
| `OPSVORN_OTLP_GRPC_KEY` | | Ingest key for calls that carry no key (see Authentication) |
| `OPSVORN_OTLP_GRPC_ALLOW_CIDRS` | | Comma-separated IP addresses and CIDR ranges allowed to call, e.g. `10.0.0.0/8,fd00::/8`. When unset, every client is allowed. |
| `OPSVORN_OTLP_GRPC_MAX_MESSAGE_MB` | `16` | Largest request message, compressed or decompressed (1–256) |
| `OPSVORN_OTLP_GRPC_MAX_INFLIGHT_MB` | `256` | Request bytes held in memory across all calls in progress (1–65536, at least the message size) |
| `OPSVORN_OTLP_GRPC_MAX_STREAMS` | `100` | Concurrent calls per connection (1–10000) |
| `OPSVORN_OTLP_GRPC_MAX_CONNECTIONS` | `1024` | Concurrent connections (1–100000) |
| `OPSVORN_OTLP_GRPC_IDLE_TIMEOUT_S` | `300` | Close connections without calls after this many seconds. `0` keeps them open (0–86400). |

Numbers outside their range fall back to the default. The certificate is read at startup, so restart Opsvorn after renewing it.

At startup, the server logs `OTLP/gRPC listening on <host>:<port>`, followed by `(TLS)` or `(cleartext HTTP/2)`. When the port is bound beyond loopback, the server also warns in two cases:

- the port has no TLS
- `OPSVORN_OTLP_GRPC_KEY` is set without an allow-list

Startup problems, such as a port already in use, a bad certificate or a rejected key, are logged. They are also reported by `GET /api/v1/telemetry/setup` (`listeners.otlpGrpc`) and shown in the **OTLP over gRPC** guide under **Data sources → Get started**.

```sh
OPSVORN_OTLP_GRPC_PORT=4317 OPSVORN_OTLP_GRPC_HOST=0.0.0.0 \
OPSVORN_OTLP_GRPC_TLS_CERT=/etc/opsvorn/tls/fullchain.pem OPSVORN_OTLP_GRPC_TLS_KEY=/etc/opsvorn/tls/privkey.pem \
pnpm start
```

With Docker, also publish the port (`-p 4317:4317`).

### 2. Point your Collector or SDKs at Opsvorn

The **OTLP over gRPC** guide in the app fills in these snippets with your host, your port and an ingest key.

**OpenTelemetry Collector.** Add an `otlp` exporter and use it in every pipeline. When the listener serves TLS, set `tls.insecure` to `false` or remove it.

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318

processors:
  batch: {}

exporters:
  otlp/opsvorn:
    endpoint: opsvorn.example.com:4317
    headers:
      authorization: "Bearer <OPSVORN_INGEST_KEY>"
    compression: gzip
    tls:
      insecure: true

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp/opsvorn]
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp/opsvorn]
    logs:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp/opsvorn]
```

**SDKs.** Every OpenTelemetry SDK reads these variables. When the listener serves TLS, use `https://` and leave out `OTEL_EXPORTER_OTLP_INSECURE`.

```sh
export OTEL_SERVICE_NAME="checkout"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,service.version=1.0.0"
export OTEL_EXPORTER_OTLP_ENDPOINT="http://opsvorn.example.com:4317"
export OTEL_EXPORTER_OTLP_PROTOCOL="grpc"
export OTEL_EXPORTER_OTLP_HEADERS="x-opsvorn-key=<OPSVORN_INGEST_KEY>"
export OTEL_EXPORTER_OTLP_COMPRESSION="gzip"
export OTEL_EXPORTER_OTLP_INSECURE="true"
```

**Jaeger remote sampling.** Some SDKs have a gRPC Jaeger remote sampler, such as the `jaeger_remote` sampler of OpenTelemetry Java (module `opentelemetry-sdk-extension-jaeger-remote-sampler`). They can poll the same address for the Ingestion control rates:

```sh
export OTEL_TRACES_SAMPLER="parentbased_jaeger_remote"
export OTEL_TRACES_SAMPLER_ARG="endpoint=http://opsvorn.example.com:4317,pollingIntervalMs=30000,initialSamplingRate=1"
```

- Samplers send no credentials. When the port is bound beyond loopback, set `OPSVORN_OTLP_GRPC_KEY` for them (see Authentication).
- Samplers send only the service name, so Opsvorn serves the rates of the environment that the service reports most.
- OpenTelemetry Java's sampler doesn't record the rate it applies, so Opsvorn can't weight its spans: request counts cover only the stored traces.
- HTTP samplers, such as OpenTelemetry Go's `jaegerremote`, poll `GET /sampling` on the main port instead.

See [Sampling](sampling.md#2-let-your-tracers-fetch-the-rates) for each client's settings.

### 3. Check that data arrives

- Open **APM → Services**, **Logs** or **Metrics** and look for the service you configured.
- Under **Data sources → Get started**, the OTLP over gRPC guide is marked live and `otlp` appears in the volume counts.
- `grpc_health_probe -addr=opsvorn.example.com:4317` answers `SERVING`. Add `-tls` when the listener serves TLS.

## Reference

### Methods

| Method | Credentials | Behaviour |
|---|---|---|
| `opentelemetry.proto.collector.trace.v1.TraceService/Export` | ingest key | Spans, as with `POST /v1/traces` |
| `opentelemetry.proto.collector.metrics.v1.MetricsService/Export` | ingest key | Metrics, as with `POST /v1/metrics` |
| `opentelemetry.proto.collector.logs.v1.LogsService/Export` | ingest key | Logs, as with `POST /v1/logs` |
| `grpc.health.v1.Health/Check` and `/Watch` | none | `SERVING` for the server (`""`), the three OTLP services, `grpc.health.v1.Health` and `jaeger.api_v2.SamplingManager`. For other names, `Check` answers `NOT_FOUND` and `Watch` answers `SERVICE_UNKNOWN`. `Watch` reports `NOT_SERVING` when Opsvorn shuts down. |
| `jaeger.api_v2.SamplingManager/GetSamplingStrategy` | ingest key, except on loopback | The service's probabilistic strategy, for the environment the service reports most, with a per-operation rate for each rule that names an exact operation. It always answers, with 100% when no rule or adaptive target applies. `serviceName` is required (at most 200 characters). See [Serving rates to clients](sampling.md#serving-rates-to-clients). |

Other methods answer `UNIMPLEMENTED`, with the list above. When some records in an `Export` call are invalid, Opsvorn stores the valid ones. The reply's `partial_success` gives the number of rejected records and the reasons.

### Authentication

Each call uses the first key it finds:

1. In the call's metadata: `authorization: Bearer <key>` (also `Basic` and `ApiKey`), `x-opsvorn-key` or `dd-api-key`.
2. `OPSVORN_OTLP_GRPC_KEY`, for clients that can't set metadata. Opsvorn checks this key at startup and doesn't start the listener if the key is rejected.
3. If there is neither, the call fails with `UNAUTHENTICATED`. The exception is `GetSamplingStrategy` from a loopback client, which needs no key.

Failures:

- A wrong or revoked key fails with `UNAUTHENTICATED` or `PERMISSION_DENIED`.
- An invalid `OPSVORN_OTLP_GRPC_KEY` fails with `PERMISSION_DENIED`.
- When the key store can't be reached, calls fail with `UNAVAILABLE` and a 5-second retry hint.
- When `OPSVORN_OTLP_GRPC_ALLOW_CIDRS` is set, other clients get `PERMISSION_DENIED` (`This client address is not allowed to use the OTLP/gRPC port`).

When `OPSVORN_OTLP_GRPC_KEY` is set, every client that can reach the port can send under that key. Restrict the port with an allow-list or a firewall.

Without TLS, ingest keys cross the network in clear text. Use TLS, a private network, or a TLS proxy that passes HTTP/2 through.

### Messages and compression

- **Content type:** `application/grpc` or `application/grpc+proto`. Other codecs, such as `application/grpc+json`, get `UNIMPLEMENTED`. Send OTLP/JSON to `POST /v1/*` on the main port instead.
- **Compression:** `grpc-encoding` `gzip`, `deflate` or `identity`. Other encodings get `UNIMPLEMENTED`.
- **Deadlines:** `grpc-timeout` is honoured. A call that runs past it ends with `DEADLINE_EXCEEDED`.
- **Retry hints:** errors worth retrying carry `google.rpc.RetryInfo` in `grpc-status-details-bin`. Exporters that read it, such as the Collector's, wait that long before retrying.
- **Not gRPC:** HTTP/2 requests other than `POST` get `405`, and other content types get `415`, each with a plain-text explanation. HTTP/1.1 clients can't connect, so send OTLP/HTTP to the main port instead.

### Status codes

| Status | When | Retried by OTLP exporters |
|---|---|---|
| `OK` | Stored. `partial_success` counts invalid records. | – |
| `INVALID_ARGUMENT` | Malformed protobuf, a request that the OTLP/HTTP endpoint would answer with 400 or 415, a malformed `grpc-timeout`, or a bad `serviceName` | No |
| `UNAUTHENTICATED`, `PERMISSION_DENIED` | No key, a wrong or revoked key, or a client outside the allow-list | No |
| `RESOURCE_EXHAUSTED` | The message is larger than `OPSVORN_OTLP_GRPC_MAX_MESSAGE_MB`, before or after decompression | No |
| `UNAVAILABLE` | Storage is unavailable (retry in 30 s), the server is busy (1 s), the key store is unreachable (5 s), or Opsvorn is shutting down | Yes |
| `DEADLINE_EXCEEDED` | The call ran past its `grpc-timeout` | Yes |
| `UNIMPLEMENTED` | Unknown method, codec or compression | No |
| `INTERNAL` | An unexpected server error, or a message that can't be decompressed | No |

### Limits and back-pressure

- The request bytes held in memory across all calls are capped by `OPSVORN_OTLP_GRPC_MAX_INFLIGHT_MB`. Calls beyond the cap get `UNAVAILABLE` (`server is busy`) with a 1-second retry hint, so exporters back off instead of overloading Opsvorn.
- Each connection carries at most `OPSVORN_OTLP_GRPC_MAX_STREAMS` concurrent calls. gRPC clients queue extra calls until a stream is free.
- Connections beyond `OPSVORN_OTLP_GRPC_MAX_CONNECTIONS` are refused.
- Idle connections are closed with `GOAWAY` after `OPSVORN_OTLP_GRPC_IDLE_TIMEOUT_S`. Clients reconnect on their next export.
- On shutdown, Opsvorn sends `GOAWAY` to every client and gives calls in progress up to 5 seconds to finish. Then it closes the remaining connections.

### Load balancers and proxies

gRPC needs HTTP/2 end to end. In front of Opsvorn, use one of these:

- TLS passthrough (TCP)
- a proxy with a gRPC or HTTP/2 backend, for example nginx `grpc_pass`, Envoy, Traefik `h2c://`, or an AWS ALB target group with protocol version gRPC

A proxy that downgrades to HTTP/1.1 breaks every call. In that case, use the OTLP/HTTP exporter.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `UNAUTHENTICATED: Missing API key` | The exporter sends no key. Add `authorization: Bearer <key>` (Collector `headers`, or `OTEL_EXPORTER_OTLP_HEADERS` for SDKs), or set `OPSVORN_OTLP_GRPC_KEY`. |
| `UNAVAILABLE: No connection established` or `connection refused` | The listener is off, still bound to `127.0.0.1`, or blocked by a firewall. Check `GET /api/v1/telemetry/setup` and `OPSVORN_OTLP_GRPC_HOST`. |
| TLS errors such as `wrong version number` or `first record does not look like a TLS handshake` | The client and the port disagree about TLS. With a cleartext port, use `tls.insecure: true` (Collector) or `http://` with `OTEL_EXPORTER_OTLP_INSECURE=true` (SDKs). With a TLS port, use `https://`. |
| `PERMISSION_DENIED: This client address is not allowed` | The client is outside `OPSVORN_OTLP_GRPC_ALLOW_CIDRS`. Behind a proxy, the allow-list sees the proxy's address. |
| `RESOURCE_EXHAUSTED: The request message … is larger than the 16 MB limit` | Lower `send_batch_max_size` in the Collector's `batch` processor, or raise `OPSVORN_OTLP_GRPC_MAX_MESSAGE_MB`. |
| Exports work directly but fail through a load balancer or proxy | The proxy speaks HTTP/1.1 to Opsvorn. Give it an HTTP/2 or gRPC backend, or use TLS passthrough or OTLP/HTTP. |
| `partial_success` warnings in the exporter's log | Some records were invalid, for example a span without a trace id. The message lists the reasons. The other records were stored. |

### Measured throughput

Four concurrent streams sent `TraceService/Export` calls of 1,000 spans each. Opsvorn stored **2,282 spans/s**, measured end to end into the span store. The Datadog trace intake reached a similar rate on the same machine, which points to the span write path as the limit, not the gRPC layer.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while other build agents were running. Treat the figure as a lower bound.

### What was tested

- **Tested against Opsvorn:**
  - the OpenTelemetry JS trace, metric and log exporters 0.223.2 on `@grpc/grpc-js` 1.14.7: with gzip and without compression, over cleartext and TLS, and with a wrong key
  - the OpenTelemetry Python 1.46.1 exporters on `grpcio` 1.86.0, over cleartext and TLS
  - raw HTTP/2 clients for every status code above, deadlines, oversized and compressed messages, the in-flight limit, the allow-list, `GOAWAY` on idle and on shutdown, health checks and `GetSamplingStrategy`
- **Not run against Opsvorn (expected to work):** the OpenTelemetry Collector's `otlp` exporter, the Go, Java and .NET SDKs, OpenTelemetry Java's `jaeger_remote` sampler, and `grpc_health_probe`. They use the same standard gRPC protocol as the clients above.

## Try it locally

```sh
pnpm build
PORT=4004 pnpm --filter @opsvorn/server exec tsx scripts/dev-wire.ts
```

Run `pnpm build` once, so the server can serve the web UI. The script starts Opsvorn in memory with three listeners:

- OTLP/gRPC on `127.0.0.1:14004`
- the APM agent port on 14104
- Fluent Forward on 14204

Override the ports with `OPSVORN_OTLP_GRPC_PORT`, `OPSVORN_APM_AGENT_PORT` and `OPSVORN_FLUENT_PORT`. The script loads an hour of history, then sends live traffic every 5 seconds. Over gRPC, it sends the traces of three services:

- `inventory-svc` (OpenTelemetry Go): sampled at the rates its `jaegerremote` sampler polls from `GET /sampling` (a 10% rule, and 1% for health checks)
- `search-indexer` (OpenTelemetry Java): sampled at the rate it polls from `GetSamplingStrategy` on this port, for the adaptive default target of 2 traces/s
- `email-sender` (OpenTelemetry Python): every trace, without sampling information

Their logs arrive through Fluent Forward (see [Fluent Bit and Fluentd](fluent.md#try-it-locally)).

Sign in as `dev@example.com` / `opsvorn-dev-pass`. Nothing is written to disk.
