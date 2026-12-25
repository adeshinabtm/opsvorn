# Fluent Bit and Fluentd

## Send over HTTPS (recommended)

Both programs can post JSON to `https://opsvorn.example.com/api/v2/logs`, compressed and with retries. No port needs to be open.

**Fluent Bit:**

```
[OUTPUT]
    Name         http
    Match        *
    Host         opsvorn.example.com
    Port         443
    URI          /api/v2/logs
    Format       json
    Compress     gzip
    Header       x-opsvorn-key <OPSVORN_INGEST_KEY>
    Tls          On
    Retry_Limit  False
```

**Fluentd.** The filter keeps the time of each record:

```
<filter **>
  @type record_transformer
  enable_ruby true
  <record>
    timestamp ${time.strftime('%Y-%m-%dT%H:%M:%S.%L%:z')}
  </record>
</filter>

<match **>
  @type http
  endpoint https://opsvorn.example.com/api/v2/logs
  headers {"x-opsvorn-key":"<OPSVORN_INGEST_KEY>"}
  content_type application/json
  json_array true
  compress gzip
  <format>
    @type json
  </format>
  <buffer>
    flush_interval 5s
    retry_forever true
  </buffer>
</match>
```

- `log`, `message` or `msg` becomes the message, and `level`, `status` or `severity` the status. Everything else is kept as attributes.
- To label everything one shipper sends, add the labels to the address: `/api/v2/logs?ddtags=env:production,team:shop`.

The **Fluent Bit and Fluentd** guide in the app fills in your address and key.

## The Forward listener

Hosted workspaces are reachable over HTTPS only, so this listener isn't available there. It is meant for development and for setups where Opsvorn runs in the same network.

Opsvorn can also run its own Fluent Forward listener. Fluent Forward (Forward protocol v1) is the protocol of Fluent Bit's `forward` output, Fluentd's `out_forward`, the Docker `fluentd` logging driver and the fluent-logger libraries, on port 24224. Logs take the same path as the [HTTP log intake](../telemetry/ingest.md):

- the same log store, per-record validation and usage accounting (source `fluent`)
- Kubernetes, Docker and journald metadata become the service, host and Datadog-style tags such as `kube_namespace` and `pod_name`
- trace ids in the records link logs to their traces under APM

The listener acknowledges a chunk only once its records are stored, so a shipper that waits for acks resends anything lost in transit. It also supports gzip-compressed chunks, the shared key handshake with optional credentials, TLS and heartbeats.

## Set up

### 1. Turn on the listener

The listener stays off until you set a port. Configure it with environment variables on the Opsvorn server:

| Variable | Default | Meaning |
|---|---|---|
| `OPSVORN_FLUENT_PORT` | off | Port to listen on, usually `24224` |
| `OPSVORN_FLUENT_HOST` | `127.0.0.1` | Address to bind. Use `0.0.0.0` to accept other machines. |
| `OPSVORN_FLUENT_INGEST_KEY` | | Ingest key the logs count against (see Authentication). Required beyond loopback. |
| `OPSVORN_FLUENT_SHARED_KEY` | | The `shared_key` of your forward outputs. Clients must pass the shared key handshake. Required beyond loopback, unless `OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED` is set. |
| `OPSVORN_FLUENT_USERNAME`, `OPSVORN_FLUENT_PASSWORD` | | Credentials that clients must also send during the handshake. They need the shared key. |
| `OPSVORN_FLUENT_TLS_CERT`, `OPSVORN_FLUENT_TLS_KEY` | | PEM certificate (chain) and key files. With both set, the port serves TLS only. |
| `OPSVORN_FLUENT_ALLOW_CIDRS` | | Comma-separated IP addresses and CIDR ranges allowed to connect, e.g. `10.0.0.0/8,fd00::/8`. When unset, every client is allowed. |
| `OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED` | `false` | `true` lets a listener beyond loopback accept clients without the handshake, such as the Docker logging driver |
| `OPSVORN_FLUENT_HOSTNAME` | `opsvorn-<host name>` | This server's name in the handshake reply. Clients reject a server that uses their own name. |
| `OPSVORN_FLUENT_MAX_MESSAGE_MB` | `16` | Largest message (1–256) |
| `OPSVORN_FLUENT_MAX_DECOMPRESSED_MB` | `64` | Largest gzip chunk once decompressed (1–1024, at least the message size) |
| `OPSVORN_FLUENT_MAX_INFLIGHT_MB` | `256` | Received bytes not yet stored, across all connections (1–65536, at least twice the message size) |
| `OPSVORN_FLUENT_MAX_CONNECTIONS` | `1024` | Concurrent connections (1–100000) |
| `OPSVORN_FLUENT_IDLE_TIMEOUT_S` | `0` | Close connections that send nothing for this many seconds. `0` keeps them open (0–86400). |

Numbers outside their range fall back to the default. The certificate is read at startup, so restart Opsvorn after renewing it.

The listener doesn't start when the settings don't add up, for example a certificate without a key, a username without a password, credentials without a shared key, or a bind beyond loopback without the ingest key and the shared key (or `OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED=true`). The reason is logged.

At startup, the server logs `Fluent Forward listening on <host>:<port>`, followed by `TLS` or `cleartext`, the handshake mode and the ingest key's name. When the port is bound beyond loopback, the server also warns in two cases:

- the port has no TLS, so logs cross the network in clear text
- the port has neither a shared key nor an allow-list, so it accepts logs from every client that can reach it

Startup problems, such as a port already in use, a bad certificate or a rejected ingest key, are logged. They are also reported by `GET /api/v1/telemetry/setup` (`listeners.fluent`) and shown in the **Fluent Bit and Fluentd** guide under **Data sources → Get started**.

Generate the shared key once, for example with `openssl rand -hex 24`, and give the same value to every forward output.

```sh
OPSVORN_FLUENT_PORT=24224 OPSVORN_FLUENT_HOST=0.0.0.0 \
OPSVORN_FLUENT_INGEST_KEY=<OPSVORN_INGEST_KEY> \
OPSVORN_FLUENT_SHARED_KEY=<OPSVORN_FLUENT_SHARED_KEY> \
OPSVORN_FLUENT_TLS_CERT=/etc/opsvorn/tls/fullchain.pem OPSVORN_FLUENT_TLS_KEY=/etc/opsvorn/tls/privkey.pem \
pnpm start
```

With Docker, also publish the port (`-p 24224:24224`). Add `-p 24224:24224/udp` for clients that send UDP heartbeats.

### 2. Point your shippers at Opsvorn

The **Fluent Bit and Fluentd** guide in the app fills in these snippets with your host and port, and shows the TLS and credential settings only when the listener uses them.

**Fluent Bit.** Add an output to `fluent-bit.conf`, then restart Fluent Bit. Without TLS, leave out the `tls` lines. With credentials, add `Username` and `Password`.

```ini
[OUTPUT]
    Name                  forward
    Match                 *
    Host                  opsvorn.example.com
    Port                  24224
    Require_ack_response  true
    Compress              gzip
    Shared_Key            <OPSVORN_FLUENT_SHARED_KEY>
    tls                   on
    tls.verify            on
```

In Kubernetes, keep Fluent Bit's `kubernetes` filter on, so logs carry the pod's metadata.

**Fluentd.** Add a match block to `fluent.conf`, then restart Fluentd. Without TLS, leave out `transport` and `tls_verify_hostname`. With credentials, add `username` and `password` inside `<server>`.

```
<match **>
  @type forward
  require_ack_response true
  compress gzip
  transport tls
  tls_verify_hostname true
  <security>
    self_hostname "#{Socket.gethostname}"
    shared_key <OPSVORN_FLUENT_SHARED_KEY>
  </security>
  <server>
    host opsvorn.example.com
    port 24224
  </server>
  <buffer>
    flush_interval 5s
  </buffer>
</match>
```

**Docker logging driver.** The driver can't run the shared key handshake or TLS. Use it only with a listener that has no shared key (beyond loopback, that takes `OPSVORN_FLUENT_ALLOW_UNAUTHENTICATED=true`) and is restricted by `OPSVORN_FLUENT_ALLOW_CIDRS`. Otherwise, send containers' logs to a local Fluent Bit that forwards them to Opsvorn.

```sh
docker run -d \
  --log-driver=fluentd \
  --log-opt fluentd-address=opsvorn.example.com:24224 \
  --log-opt tag="docker.{{.Name}}" \
  --log-opt fluentd-async=true \
  my-app:latest
```

**fluent-logger libraries.** Applications can send directly, for example with `fluent-logger` for Node.js:

```js
const { createFluentSender } = require('fluent-logger');

const logger = createFluentSender('checkout', {
  host: 'opsvorn.example.com',
  port: 24224,
  requireAckResponse: true,
  security: { clientHostname: 'checkout-1', sharedKey: process.env.OPSVORN_FLUENT_SHARED_KEY },
  tls: true,
});

logger.emit('orders', { message: 'order placed', level: 'info', trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' });
```

### 3. Check that logs arrive

- Open **Logs** and search for `@fluent.tag:*`, or for your service.
- Under **Data sources → Get started**, the Fluent Bit and Fluentd guide is marked live and `fluent` appears in the volume counts.
- The shipper's own log shows no retries: no `[error] [output:forward` lines in Fluent Bit, and no `failed to flush the buffer` warnings in Fluentd.

## Reference

### Protocol

Opsvorn reads every event mode of the Forward protocol v1:

| Mode | Message |
|---|---|
| Message | `[tag, time, record, option?]` |
| Forward | `[tag, [[time, record], …], option?]` |
| PackedForward | `[tag, entries, option?]`, where `entries` holds `[time, record]` arrays back to back |
| CompressedPackedForward | PackedForward with the option `compressed: "gzip"` |

- **Time:** EventTime (extension type 0, nanoseconds), the MessagePack timestamp, or integer or float seconds. When the time has whole seconds only, a more precise time in the record (`time`, `timestamp`, `@timestamp`, `ts` or `date`) within the same second is used instead. Events without a usable time get the time they arrived.
- **Fluent Bit metadata:** entries shaped `[[time, metadata], record]` keep the metadata under `fluent.metadata`. Fluent Bit's group start and end markers, and Fluentd's empty events, are skipped.
- **Options:** `chunk` asks for an acknowledgement (`{ack: <chunk>}`), sent once the chunk's records are stored. `compressed` accepts `gzip` and `text`. Fluent Bit's `fluent_signal` must be `0` (logs). Metrics and traces sent this way are counted invalid: send them with Fluent Bit's `opentelemetry` output to `/v1/metrics` and `/v1/traces` instead.
- **Heartbeats:** a `nil` message over TCP is a heartbeat. UDP heartbeats on the same port number, which old Fluentd outputs send with `heartbeat_type udp`, are answered with one zero byte. When the UDP port can't be bound, the server warns at startup and TCP still works.

### Acknowledgements and delivery

Opsvorn stores records in batches of up to 5,000 records or 4 MB, or after 1 second, whichever comes first. A client waiting for an ack doesn't wait for the batch to fill: its records are stored as soon as Opsvorn has read what it sent.

- A chunk is acknowledged only after all its records are stored. Invalid events in it are counted, and the chunk is still acknowledged, so the client doesn't resend it forever.
- When the log store is unavailable, Opsvorn closes the connection without acknowledging. The client resends the chunk later.
- Delivery is at least once: a chunk resent after a lost ack is stored again.
- Without `require_ack_response`, nothing confirms storage, and records in transit can be lost.
- On shutdown, Opsvorn stops reading, stores and acknowledges what it received, then closes each connection. Connections still open after 5 seconds are dropped.

### Authentication

The Forward protocol has no API key. Opsvorn protects the port in three ways:

- **Shared key handshake.** With `OPSVORN_FLUENT_SHARED_KEY` set, Opsvorn greets each connection with `HELO`. The client must answer with `PING` within 10 seconds, proving it knows the key (and the username and password, when configured). Opsvorn answers `PONG` with its own proof, so the client knows that it reached a server with the key too. A failed handshake gets `PONG` with the reason (`shared_key mismatch`, `username/password mismatch`, `invalid PING message`, or `the server requires the shared key handshake`), and the connection is closed. Records sent before the handshake fail it.
- **Allow-list.** With `OPSVORN_FLUENT_ALLOW_CIDRS` set, connections from other addresses are closed at once, and their UDP heartbeats are ignored.
- **TLS.** With a certificate and key, the port serves TLS only. Without TLS, the shared key isn't sent in clear text (the handshake exchanges SHA-512 digests), but the logs are.

Logs count against `OPSVORN_FLUENT_INGEST_KEY`. The key is checked at startup, and the listener doesn't start if the key is rejected. It is checked again before each batch is stored, which also updates its last-used time:

- Once the key is revoked, Opsvorn stops storing and acknowledging, and closes connections with `OPSVORN_FLUENT_INGEST_KEY is no longer accepted`. Set a new key and restart Opsvorn.
- When the key store can't be reached, the connection is closed without acks, and the client resends later.

On loopback, the ingest key is optional.

### Field mapping

| Log field | From |
|---|---|
| message | `log`, `message`, `msg` or `MESSAGE` (journald), without a trailing newline. A line that holds a JSON object is parsed: its fields join the record (the record's own fields win), and its own `message`, `msg` or `log` becomes the message. Records without a message show their fields as JSON. |
| status | `level`, `severity`, `status`, `loglevel`, `log_level`, `levelname`, journald `PRIORITY`, or ECS `log.level`, including pino's numeric levels. Otherwise `error` for `stream: stderr`, and `info` for everything else. |
| service | `service`, `service.name` or `dd.service`, or `service:` in `ddtags` or `tags`. Then the pod labels `tags.datadoghq.com/service`, `app.kubernetes.io/name`, `app` and `k8s-app`. Then the container's name, journald's `SYSLOG_IDENTIFIER` or `_SYSTEMD_UNIT`, and finally the first part of the tag that names an application (`shop.checkout` → `shop`, `docker.web` → `web`). |
| env | `env` or `dd.env`, `env:` in `ddtags`, or the pod label `tags.datadoghq.com/env` |
| host | the Kubernetes node, `host`, `hostname`, `host.name`, journald's `_HOSTNAME`, or `host:` in `ddtags`. Records from clients on loopback default to the Opsvorn server's host name. |
| source | `ddsource` or `source`, `source:` in `ddtags`, `journald` for journald records, or the container image's short name |
| trace and span ids | `dd.trace_id` and `dd.span_id` (Datadog's decimal ids, or hex), `trace_id`, `traceId`, `trace.id` or `otel.trace_id`, and the matching span fields |
| tags | `ddtags` (comma-separated) and `tags` (a list of strings), which win over the derived tags below. The pod's metadata gives `kube_namespace`, `pod_name`, `kube_container_name`, `container_name`, `container_id`, `image_name`, `short_image`, `image_tag`, `kube_deployment` and `kube_replica_set`, and `kube_app_*` from the `app.kubernetes.io/*` labels. `version` comes from `dd.version` or the label `tags.datadoghq.com/version`. The Docker driver gives `container_name` and `container_id`. |
| attributes | every other field, plus `fluent.tag` (the event's tag) and `fluent.metadata` (Fluent Bit's event metadata) |

Without the `kubernetes` filter, Fluent Bit's tail tags (`kube.var.log.containers.<pod>_<namespace>_<container>-<id>.log`) still give the pod, namespace, container and container id. The Docker driver's `source` field (`stdout` or `stderr`) becomes `stream`.

**Dropped:** the pods' annotations, which are large and may hold configuration.

### Limits and back-pressure

- Each connection handles its messages in order, and stops reading from the socket while it works. A slow log store slows the client down through TCP instead of filling Opsvorn's memory. At most 4 messages are decoded or stored at once across all connections.
- Received bytes not yet stored, across all connections, are capped by `OPSVORN_FLUENT_MAX_INFLIGHT_MB`. A connection whose data goes beyond the cap is closed. The records already read from it are stored, but not acknowledged, and the client resends them. Above half the cap, batches are stored without waiting to fill.
- A message larger than `OPSVORN_FLUENT_MAX_MESSAGE_MB`, or one that isn't a MessagePack array (HTTP, JSON or syslog sent to the wrong port), closes the connection. The messages before it are stored and acknowledged.
- A gzip chunk that inflates beyond `OPSVORN_FLUENT_MAX_DECOMPRESSED_MB`, or uses other compression, is counted invalid and acknowledged.
- Invalid events are counted in the usage figures, and the rest of the chunk is stored. Examples are a record that isn't a map, or one with more than 100,000 values. When packed entries are cut short, the rest of that chunk is lost.
- Clients that don't read their acks (more than 1 MB unread) are disconnected.
- Connections beyond `OPSVORN_FLUENT_MAX_CONNECTIONS` are refused.
- Warnings about clients, data and credentials are logged at most once a minute each, with a count of the problems since the last one.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `connection refused`, or Fluentd's `no nodes are available` | The listener is off, still bound to `127.0.0.1`, or blocked by a firewall. Check `GET /api/v1/telemetry/setup` and `OPSVORN_FLUENT_HOST`. |
| Opsvorn logs `rejected the client at …: shared_key mismatch` | The forward output's shared key differs from `OPSVORN_FLUENT_SHARED_KEY`. |
| Opsvorn logs `the server requires the shared key handshake`, or `sent no PING within 10 s` | The client doesn't run the handshake. Set `Shared_Key` (Fluent Bit) or a `<security>` section (Fluentd). The Docker driver can't do it, so see step 2. |
| Opsvorn logs `username/password mismatch` | Set the same `Username` and `Password` (Fluent Bit), or `username` and `password` in `<server>` (Fluentd). |
| TLS errors such as `wrong version number` | The client and the port disagree about TLS. Turn `tls` on or off in the output to match the listener. |
| Opsvorn logs `refused a connection from … (not in OPSVORN_FLUENT_ALLOW_CIDRS)` | Add the client's network. Behind NAT or a proxy, the allow-list sees the translated address. |
| Opsvorn logs `a message larger than 16 MiB` | Lower the output's chunk size, or raise `OPSVORN_FLUENT_MAX_MESSAGE_MB`. |
| Opsvorn logs `is the client speaking the Forward protocol in MessagePack?` | Something other than a forward output is sending to the port. Send HTTP and syslog to their own endpoints. |
| Opsvorn logs `OPSVORN_FLUENT_INGEST_KEY is no longer accepted` | The key was revoked. Create a new ingest key, set it and restart Opsvorn. |
| Fluent Bit metrics or traces are counted invalid | Send them with Fluent Bit's `opentelemetry` output to `/v1/metrics` and `/v1/traces` on the main port. |
| Logs have no service, or the wrong one | Set `service` in the record (Fluent Bit's `modify` filter, Fluentd's `record_transformer`), or the pod label `tags.datadoghq.com/service`. |
| Some logs arrive twice | A chunk was resent after its ack was lost, for example during a restart. See Acknowledgements and delivery. |

### Measured throughput

Two connections sent PackedForward messages of 1,000 Kubernetes container log records each, with JSON lines and trace ids. Each connection waited for a chunk's ack before sending the next. Opsvorn stored **2,653 records/s**, measured end to end into the log store.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while other build agents were running. Treat the figure as a lower bound.

### What was tested

- **Tested against Opsvorn:**
  - `fluent-logger` for Node.js 3.4.1: the Message, PackedForward and CompressedPackedForward modes with acks, and the shared key handshake over TLS
  - `fluent-logger` for Python 0.11.1: the Message mode with nanosecond EventTime
  - raw clients for every mode, Fluent Bit's event metadata and group markers, heartbeats over TCP and UDP, the handshake with credentials, the allow-list, every limit, the ingest key's revocation, and shutdown
- **Not run against Opsvorn (expected to work):** Fluent Bit's `forward` output, Fluentd's `out_forward` and the Docker `fluentd` logging driver. They speak the same Forward protocol v1 as the clients above.

## Try it locally

```sh
pnpm build
PORT=4004 pnpm --filter @opsvorn/server exec tsx scripts/dev-wire.ts
```

Run `pnpm build` once, so the server can serve the web UI. The script starts Opsvorn in memory with Fluent Forward on `127.0.0.1:14204`, next to OTLP/gRPC on 14004 and the APM agent port on 14104. Override the port with `OPSVORN_FLUENT_PORT`.

The script plays Fluent Bit in a Kubernetes cluster. It sends the container logs of the six shop services and the ingress-nginx controller, as Fluent Bit's tail input and `kubernetes` filter would. The logs travel in PackedForward messages with acks, under the ingest key "Fluent Bit (kube)". It loads an hour of history, then sends live logs every 5 seconds. Logs written during a request carry its trace id, so they show up in the trace view under **APM**.

Sign in as `dev@example.com` / `opsvorn-dev-pass`. Nothing is written to disk.
