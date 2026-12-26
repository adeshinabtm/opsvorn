# Opsvorn SDK for Node.js

`@opsvorn/sdk-node` instruments a Node.js app with one line at startup and sends Opsvorn:

- distributed traces
- logs linked to those traces
- errors with parsed stack frames
- custom metrics
- Node.js runtime metrics

It sends everything as OTLP/HTTP JSON to the intake endpoints described in
[Telemetry intake](../telemetry/ingest.md). The package has no runtime dependencies and no native
code. It runs on Node.js 18.19 or newer (20 and 22 recommended).

This page covers setup and how the SDK's data maps into Opsvorn. The package README
([`packages/sdk-node/README.md`](../../packages/sdk-node/README.md)) has the full API, every
configuration option, and migration steps from dd-trace and the OpenTelemetry SDK.

## Set up

In the UI, **Data sources → Get started → Node.js (Opsvorn SDK)** shows these steps with your server
URL and an ingest key filled in.

1. **Create an ingest key** under **Data sources → Ingest keys**, or from the guide.
2. **Install the SDK from your Opsvorn server.** No registry access is needed:

   ```sh
   npm install https://opsvorn.example.com/sdk/node/latest.tgz
   ```

   For reproducible installs, use the versioned tarball URL from `GET /sdk/node` instead (see
   [Downloads](#downloads)). Once the package is published to npm, the command will be
   `npm install @opsvorn/sdk-node`.
3. **Start the app with the SDK loaded first:**

   ```sh
   export OPSVORN_ENDPOINT=https://opsvorn.example.com
   export OPSVORN_INGEST_KEY=vgi_...
   export OPSVORN_SERVICE=checkout OPSVORN_ENV=prod OPSVORN_VERSION=1.4.2

   node --import @opsvorn/sdk-node/register server.mjs   # ES modules and CommonJS (Node 18.19+, 20.6+)
   node -r @opsvorn/sdk-node/register server.js          # CommonJS only
   ```

   When you can't change the command, set `NODE_OPTIONS="--import @opsvorn/sdk-node/register"`.
   Or initialize from code, in a file that loads before anything else:

   ```js
   // instrument.mjs, started with: node --import ./instrument.mjs server.mjs
   import opsvorn from '@opsvorn/sdk-node';
   opsvorn.init({ service: 'checkout', env: 'prod' });
   ```

4. **Verify.** The app prints one line at startup:

   ```text
   [opsvorn] Opsvorn SDK for Node.js 0.2.0 started: service=checkout env=prod version=1.4.2 endpoint=https://opsvorn.example.com integrations=http,fetch,express,…
   ```

   After a few requests, the service appears under **APM → Services**:
   - Logs linked to its traces appear in **Logs**.
   - Errors appear under **APM → Errors**.
   - Runtime metrics appear on the service's **Runtime** tab.

   The Get started guide also confirms when data arrives.

**Flush on shutdown.** The SDK never installs signal handlers, so servers should call
`await opsvorn.shutdown()` in their `SIGTERM` handler. These cases are flushed automatically and
synchronously, for at most about 3 s:
- uncaught exceptions
- unhandled rejections
- `process.exit()`

**Containers.** Install the SDK in the image and start Node with it:

```dockerfile
ENV NODE_ENV=production OPSVORN_ENDPOINT=https://opsvorn.example.com OPSVORN_SERVICE=checkout OPSVORN_ENV=prod
CMD ["node", "--import", "@opsvorn/sdk-node/register", "server.js"]
```

On Kubernetes:
- Put the ingest key in a Secret.
- Pass `NODE_OPTIONS=--import @opsvorn/sdk-node/register` along with the other `OPSVORN_*` variables.
- Start the container with `node`, not `npm start`, so `SIGTERM` reaches the app.

### Migrating from dd-trace or OpenTelemetry

- **dd-trace:** replace `-r dd-trace/init` with `-r @opsvorn/sdk-node/register`, and set
  `OPSVORN_ENDPOINT` and `OPSVORN_INGEST_KEY`.
  - `DD_SERVICE`, `DD_ENV`, `DD_VERSION`, `DD_TAGS` and the other common `DD_*` settings keep
    working.
  - The SDK sends and reads Datadog trace headers, so traces stay connected while services move
    over one at a time.
- **OpenTelemetry:** the SDK honours these variables:
  - `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES`
  - `OTEL_EXPORTER_OTLP_*`
  - `OTEL_TRACES_SAMPLER` and `OTEL_PROPAGATORS`
  - `OTEL_SDK_DISABLED`

  Spans created through `@opentelemetry/api` join the SDK's traces. You can also keep the
  OpenTelemetry SDK and point its OTLP exporter at Opsvorn; see the "OpenTelemetry SDK" guide.

## Configuration

Each setting is resolved from the first source that has a valid value, in this order:
1. options passed to `init()`
2. `OPSVORN_*` variables
3. `OTEL_*` variables
4. `DD_*` variables

| Variable | Default | Description |
| --- | --- | --- |
| `OPSVORN_ENDPOINT` | `http://localhost:3000` | Opsvorn base URL. Signals go to `/v1/traces`, `/v1/logs` and `/v1/metrics` under it. |
| `OPSVORN_INGEST_KEY` | none | Ingest key, sent as `Authorization: Bearer`. |
| `OPSVORN_SERVICE` | `name` in package.json | Service name. |
| `OPSVORN_ENV` | none | Environment. |
| `OPSVORN_VERSION` | `version` in package.json | Version, used for deployment tracking. |
| `OPSVORN_TAGS` | none | `k:v,k2:v2`, added to every span, log and metric. |
| `OPSVORN_SAMPLE_RATE` | `1` | Share of traces kept (0–1). Traces with an error are always kept. |
| `OPSVORN_REMOTE_SAMPLING` | `true` | Use sampling rates from the server when it provides them (see [Requests to Opsvorn](#requests-to-opsvorn)). |
| `OPSVORN_PROPAGATION` | `tracecontext,datadog` | Header styles injected into outgoing requests: `tracecontext`, `datadog`, `b3`, `b3multi` or `none`. Incoming requests are read in every style. |
| `OPSVORN_LOGS_INJECTION` | `true` | Add `trace_id`, `span_id`, `service`, `env` and `version` to pino, winston and bunyan records. |
| `OPSVORN_LOGS_CAPTURE` | `true` | Send logger records to Opsvorn. |
| `OPSVORN_CONSOLE_CAPTURE` | `false` | Also send `console.*` output. |
| `OPSVORN_RUNTIME_METRICS` | `true` | Send runtime metrics every 10 s. |
| `OPSVORN_PROFILING` | `false` | Continuous CPU profiling of the main thread (see [Continuous profiling](#continuous-profiling)). `DD_PROFILING_ENABLED` also works. |
| `OPSVORN_PROFILING_INTERVAL` | `60000` | How often a CPU profile is uploaded, in ms (1,000 to 600,000). |
| `OPSVORN_DEBUGGER` | `false` | Let people add log points and metric points to running code with the [live debugger](../live-debugger.md). |
| `OPSVORN_INSTRUMENTATIONS` | all | `http,express` enables only those; `-pino` disables one. |
| `OPSVORN_DEBUG` | `false` | Print the configuration, every export and Opsvorn's HTTP errors to stderr. |
| `OPSVORN_ENABLED` | `true` | `false` turns the SDK into a no-op. |

The README lists the rest:
- the flush interval and export timeout
- `appRoot`, and the git repository and commit used for code links
- middleware spans and the startup line
- every `OTEL_*` and `DD_*` alias

## Reference

### Requests to Opsvorn

| Request | When | Body |
| --- | --- | --- |
| `POST /v1/traces` | Every 5 s (`OPSVORN_FLUSH_INTERVAL`), or as soon as 512 spans are queued | OTLP JSON `ExportTraceServiceRequest`, gzip-compressed |
| `POST /v1/logs` | Same schedule as traces | OTLP JSON `ExportLogsServiceRequest`, gzip-compressed |
| `POST /v1/metrics` | Every 10 s | OTLP JSON `ExportMetricsServiceRequest`, gzip-compressed. Holds custom, runtime and SDK health metrics. |
| `GET /sampling?service=<name>` | At startup, then every 60 s, or the response's `Cache-Control: max-age` (15 s to 1 h) | None. Sends `If-None-Match` with the last `ETag`. |
| `POST /ingest?name=<service>.cpu{…}&from=&until=&format=folded&…` | With `OPSVORN_PROFILING=true`: every 60 s (`OPSVORN_PROFILING_INTERVAL`), and once more at exit | Folded stacks (`text/plain`), gzip-compressed. See [Continuous profiling](#continuous-profiling). |
| `GET /v1/debugger/probes?service=<name>&instance=…` | With `OPSVORN_DEBUGGER=true`: every 5 s | None. Sends `If-None-Match` with the last `ETag`. |
| `POST /v1/debugger/status`, `POST /v1/debugger/snapshots` | With `OPSVORN_DEBUGGER=true`: when the state of a point changes, and every second while records are waiting | JSON: up to 100 states, up to 50 records |

**Auth.** Every request carries `Authorization: Bearer <ingest key>` and `User-Agent:
opsvorn-sdk-node/<version>`. Profile uploads send the key as the HTTP Basic password instead
(`Authorization: Basic base64("opsvorn:<ingest key>")`), as Pyroscope clients do.

**Rejected key.** On a 401 or 403 response, the batch is dropped. stderr gets one line, even with
debug off:

```text
[opsvorn] Opsvorn rejected the ingest key (HTTP 401); telemetry is dropped until OPSVORN_INGEST_KEY is a valid key
```

**Retries.** These failures are retried up to 5 times with jittered exponential backoff (at most
30 s between attempts):
- 408 and 429 responses
- 5xx responses
- network errors

A `Retry-After` header of up to 60 s is honoured. Other 4xx responses are not retried. Every failed
attempt counts in `opsvorn.sdk.export.errors`.

**No feedback loops.** The SDK never traces its own requests.

**Remote sampling.** The `/sampling` endpoint is expected to be provided by the server; it isn't
yet. Until it is, the server answers 404 and the SDK uses `OPSVORN_SAMPLE_RATE`. The SDK reads
Jaeger's remote sampling JSON:
- `probabilisticSampling.samplingRate`
- `operationSampling.defaultSamplingProbability`
- `operationSampling.perOperationStrategies`, matched against the name of the trace's local root
  span

Remote rates take precedence over `OPSVORN_SAMPLE_RATE`. Rate-limiting strategies are ignored.

### Continuous profiling

With `OPSVORN_PROFILING=true`, V8's CPU profiler samples the main thread at 100 Hz. The SDK cuts the
samples into windows of `OPSVORN_PROFILING_INTERVAL` (60 s). A worker thread converts each finished
window to folded stacks and compresses it, and the SDK uploads it to Opsvorn's Pyroscope-compatible
endpoint:

```text
POST /ingest?name=checkout.cpu{service=checkout,env=prod,version=1.4.2,host=web-1}
  &from=1765584000&until=1765584060&format=folded&sampleRate=100&spyName=opsvorn-node
  &units=samples&aggregationType=sum
Authorization: Basic base64("opsvorn:<ingest key>")
Content-Type: text/plain
Content-Encoding: gzip

processImmediate (node:internal/timers:438);handle (src/jobs.js:40);render (src/render.js:12) 312
processTicksAndRejections (node:internal/process/task_queues:77);query (pg/lib/client.js:512) 9
(garbage collector) 41
```

- `{`, `}`, `=`, `,` and whitespace in the service, env, version and host labels are replaced
  with `_`.
- `from` and `until` are Unix seconds; `until` is always after `from`.
- Each line is one stack, root first, then its sample count. A frame is `function (file:line)`,
  where the line is the first line of the function. Application files are relative to the git
  repository root, the same as error frames. Dependencies are shown from their package folder,
  Node.js internals as `node:…`. Idle samples are left out; `(program)` (V8 and native code) and
  `(garbage collector)` stay.
- Uploads are retried twice on network errors, 408, 429 and 5xx. A 404, 405 or 501 response
  turns profiling off for the life of the process, with one line on stderr.
- The window that is being recorded is uploaded when the process exits on its own and by
  `opsvorn.shutdown()`. `process.exit()`, a crash or a signal without a handler loses it.

Windows are rotated with `console.profile()` titles that start with `opsvorn-sdk-node:`, the next one
starting before the previous one ends. V8's profiler then runs for the life of the process: starting
it pauses the app once for 10 to 70 ms, depending on how much code is loaded, and each window costs
the main thread about 0.1 ms plus 2 to 4 ms to serialize a minute of samples. Restarting the
profiler for every window instead would pause the app for 10 to 70 ms each minute. The worker thread
adds about 18 MB of memory; see [Measured overhead](#measured-overhead) for the CPU cost.

### Downloads

The server builds the npm tarball from `packages/sdk-node` the first time it is requested, or from
`OPSVORN_SDK_NODE_DIR` if that is set. Downloads need no authentication.

| Request | Response |
| --- | --- |
| `GET /sdk/node` | JSON with these fields:<br>• `name` and `version`<br>• `tarball` (the versioned URL)<br>• `latest`<br>• `install` (an `npm install …` command)<br>• `integrity` (sha512) and `shasum` (sha1)<br>• `size`, `unpackedSize` and `files`<br>• `node` (the supported Node.js range)<br>Sent with `Cache-Control: no-cache`. |
| `GET /sdk/node/latest.tgz` | The tarball for the current version, with an `ETag` and `Cache-Control: no-cache`. |
| `GET /sdk/node/opsvorn-sdk-node-<version>.tgz` | The same tarball, cached for 5 minutes. Other versions return 404. |

Both tarball routes answer `If-None-Match` with 304.

A lockfile records the integrity hash of the file it downloaded. If the lockfile points at
`latest.tgz`, installs fail with `EINTEGRITY` after the server is upgraded. Use the versioned URL in
projects with a lockfile.

### How fields map

**Resource** (every signal):

| Opsvorn field | Set from |
| --- | --- |
| Service | `service.name`: `init({ service })`, `OPSVORN_SERVICE`, `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `DD_SERVICE`, `name` in package.json, then `node` |
| Environment (`env`) | `deployment.environment.name`: `init({ env })`, `OPSVORN_ENV`, `OTEL_RESOURCE_ATTRIBUTES`, then `DD_ENV` |
| Version | `service.version`: `init({ version })`, `OPSVORN_VERSION`, `OTEL_RESOURCE_ATTRIBUTES`, `DD_VERSION`, then `version` in package.json |
| Host | `host.name`: `init({ hostname })`, `OPSVORN_HOSTNAME`, `DD_HOSTNAME`, `OTEL_RESOURCE_ATTRIBUTES`, then `os.hostname()` |
| Language (APM service page) | `telemetry.sdk.language` = `nodejs` |

Traces also carry the full resource, which Opsvorn keeps on spans as resource attributes:
- `telemetry.sdk.name` (`opsvorn`) and `telemetry.sdk.version`
- `process.runtime.name`, `process.runtime.version` and `process.runtime.description`
- `process.pid`, `process.executable.name` and `process.command`
- `os.type` and `host.arch`
- `vcs.repository.url.full` and `vcs.ref.head.revision`, when known

Logs and metrics carry only the service, env, version, host and your tags. Opsvorn turns every other
resource attribute into a tag on those signals, so this keeps per-process values such as
`process.pid` out of metric cardinality.

**Spans:**

| Opsvorn | From the SDK span |
| --- | --- |
| Trace and span ids | 128-bit trace ids and 64-bit span ids, in hex. Incoming Datadog ids (64-bit decimal, with `_dd.p.tid` for the high 64 bits) and B3 ids are converted. |
| Name | Server spans: `GET /users/:id`, from the framework's route template (`http.route`). Requests that match no route use the method alone. Client spans: the method. Database spans: the operation and database (`SELECT shop`). Redis spans: the command. |
| Resource | Derived by Opsvorn from the attributes:<br>• server spans: method and route<br>• client spans: method, host and normalized path<br>• SQL: operation and table<br>• Redis: the command |
| Kind | `server`, `client`, `internal`, `producer` or `consumer`. |
| Status | `error` when the span status is ERROR:<br>• thrown or rejected errors<br>• errors passed to `next(err)` in Express<br>• 5xx responses on server spans<br>• 4xx and 5xx responses and network errors on client spans |
| HTTP status | `http.response.status_code`. |
| Downstream dependency | Inferred by Opsvorn from `server.address` and `db.system`. |
| Error issue | The `exception` span event: `exception.type`, `exception.message` and `exception.stacktrace`. It also has `opsvorn.exception.frames`: JSON frames with file, line, function, an in-app flag and source context. |
| Code origin | On route spans: `code.function`, `code.file.path`, `code.line.number`, and `opsvorn.code.path` (relative to the repository root). |
| Sampling weight | `opsvorn.sample_rate`, the probability the trace was kept with. |

Other attributes follow the OpenTelemetry semantic conventions:
- `http.request.method`, `url.path`, `url.full`
- `server.address`, `server.port`, `client.address`
- `user_agent.original`
- `db.system`, `db.name`, `db.operation`, `db.statement`

**Logs:**

| Opsvorn | From the SDK log record |
| --- | --- |
| Status | Severity number:<br>• pino and bunyan levels 10–60 become trace, debug, info, warn, error and critical<br>• winston and console level names map the same way; `fatal`, `emerg` and `panic` become critical |
| Message | The log message: pino's and bunyan's `msg`, winston's `message`. |
| Trace and span | The `traceId` and `spanId` of the span that was active when the record was written. |
| Attributes | Every other field of the record, plus `logger.name`. `Error` values become `exception.type`, `exception.message` and `exception.stacktrace`. |
| Tags | `version` and your tags. |

**Metrics:**

| SDK call | Sent as | Opsvorn type |
| --- | --- | --- |
| `increment`, `decrement` | Delta sum | count |
| `gauge` | Gauge, the last value in the interval | gauge |
| `histogram`, `distribution`, `timing` | Exponential histogram | distribution: `p50` to `p99`, `max`, `count` and `sum` all work |
| `set` | Gauge of the number of distinct values in the interval | gauge |

Metric tags are the call's tags plus `service`, `env`, `version` and your tags. The host comes from
`host.name`.

### Runtime metrics and the Runtime tab

Every 10 s the SDK sends `runtime.node.*` metrics, using Datadog's names. They cover:
- CPU
- memory and the V8 heap, including usage per heap space
- event loop delay (a distribution) and utilization
- GC pauses, overall and by type
- active handles and requests
- uptime

The README lists every metric with its unit.

The APM service page's **Runtime** tab charts them for the selected env, version and time range:
- **Split by host** draws one line per instance.
- Each chart opens in the metrics explorer.

The curated charts for each language live in `apps/web/src/pages/apm/runtime/langs/<language>.ts`.
Each file default-exports `{ language, title, charts: [{ id, title, unit, series: [{ metric, agg,
label }] }] }`. These fields are optional:
- on charts: `description`, `type` (`line`, `area` or `bars`) and `stacked`
- on series: a `by` tag

For a language with no file, the tab draws one chart for each `runtime.*` metric the service
reports.

### Limits

| Limit | Value | When exceeded |
| --- | --- | --- |
| Spans waiting to be sent | 2,048 | New spans are dropped and counted in `opsvorn.sdk.spans.dropped`. |
| Log records waiting to be sent | 2,048 | New records are dropped and counted in `opsvorn.sdk.logs.dropped`. |
| Spans per trace held in memory | 1,000 | The trace is sent early. |
| Finished spans waiting for their trace to end | 4,096 | The oldest traces are sent early. Traces still open after 5 minutes are also sent. |
| Span attributes / events / links | 128 / 64 / 32 | Extra ones are dropped. |
| Attribute string length | 4 KB, or 32 KB for stack traces and SQL | Truncated. |
| Error frames JSON | 24 KB | Source context is dropped first, then frames. |
| Log message | 64 KB | Truncated. |
| Log attributes | 128 | Extra ones are dropped. |
| Metric series per 10 s interval | 10,000 | New series are dropped until the next interval. |

The server's own intake limits (body size and rate) are in [Telemetry intake](../telemetry/ingest.md).

### Measured overhead

Measured with the benchmark in `packages/sdk-node/bench` (see its README to reproduce it): an Express 5
app under load, uninstrumented, with the Opsvorn SDK and with dd-trace, all exporting to a local stub.

Node.js v20.20.0, Apple M1 Pro (8 cores), Darwin 25.2.0; 1-minute load average 20.4 at the start and 23.1 at the end. Each run: 5 s warm-up, 10 s closed loop over 32 connections, then 10 s at a fixed 500 requests/s over 16 connections. Median of 3 interleaved rounds.

**Hello world** (`GET /hello/world`)

| | Max requests/s | CPU per request | p50 at 500/s | p99 at 500/s | CPU at 500/s | Peak RSS | Startup | Sent per request |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Uninstrumented | 12,795 | 79 µs | 0.31 ms | 4.75 ms | 11.7 % | 111 MB | 117 ms | - |
| Opsvorn SDK 0.1.0 | 11,372 (-11 %) | 99 µs (+24 %) | 0.30 ms | 4.18 ms | 13.9 % | 132 MB | 144 ms | 58 B |
| dd-trace 5.139.0 | 8,084 (-37 %) | 141 µs (+78 %) | 0.33 ms | 4.95 ms | 15.6 % | 191 MB | 318 ms | 1,949 B |

**One PostgreSQL query per request** (`GET /items/42`)

| | Max requests/s | CPU per request | p50 at 500/s | p99 at 500/s | CPU at 500/s | Peak RSS | Startup | Sent per request |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Uninstrumented | 7,646 | 110 µs | 0.75 ms | 33.19 ms | 15.2 % | 125 MB | 147 ms | - |
| Opsvorn SDK 0.1.0 | 6,155 (-20 %) | 161 µs (+47 %) | 0.71 ms | 25.37 ms | 20.9 % | 142 MB | 166 ms | 119 B |
| dd-trace 5.139.0 | 4,922 (-36 %) | 212 µs (+93 %) | 0.77 ms | 26.12 ms | 22.3 % | 200 MB | 342 ms | 2,619 B |

- On hello world the SDK adds about 20 µs of CPU per request, which is 11 % of the maximum
  throughput of an app that does nothing else. With one PostgreSQL query per request (two spans) it
  adds about 50 µs. dd-trace with its defaults adds about twice as much.
- At 500 requests/s, median latency doesn't change. The machine was shared with other heavy jobs, so
  the p99 column mostly shows that noise.
- The SDK adds about 20 MB of memory and 20 to 30 ms of startup.
- dd-trace sends uncompressed MessagePack to a local Datadog Agent; the SDK sends compressed OTLP
  straight to Opsvorn. So "Sent per request" is not a like-for-like comparison of what goes over the
  internet.

**Continuous profiling** (hello world with `OPSVORN_PROFILING=true` and dd-trace's
`DD_PROFILING_ENABLED=true`, uploading every 10 s so that the measured phases include uploads). This
was a separate run on a busier machine (load average 38.2 at the start and 19.6 at the end, median of
2 rounds), so compare rows within this table only.

| | Max requests/s | CPU per request | p50 at 500/s | p99 at 500/s | CPU at 500/s | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Uninstrumented | 6,185 | 170 µs | 0.38 ms | 2.35 ms | 16.0 % | 111 MB |
| Opsvorn SDK 0.1.0 | 6,582 | 177 µs | 0.45 ms | 2.78 ms | 23.9 % | 130 MB |
| Opsvorn SDK 0.1.0 + profiling | 6,236 | 184 µs | 0.48 ms | 2.89 ms | 26.3 % | 148 MB |
| dd-trace 5.139.0 | 5,429 | 237 µs | 0.53 ms | 10.94 ms | 29.9 % | 239 MB |
| dd-trace 5.139.0 + profiling | 3,984 | 320 µs | 0.52 ms | 5.24 ms | 33.7 % | 213 MB |

- Opsvorn's profiler added about 7 µs of CPU per request (+4 %), less than the difference between
  rounds, and 18 MB of memory for the worker thread that converts profiles. dd-trace's profiler
  added about 80 µs (+35 %); its defaults are a wall-time and a heap profiler rather than CPU time
  only, so the two don't record the same thing.
- Measured side by side outside the benchmark (3 pairs of processes, 30 s each), profiling costs an
  idle process about 7 ms of CPU per second (0.7 % of one core) and a process kept 60 % busy with
  JSON work 3 to 17 ms per second (0.5 to 3 %).
- A 10 s window of this app compressed to about 3.7 KB; an idle process's window is a few hundred
  bytes.

## Troubleshooting

- **Nothing arrives.**
  - Look for the `Opsvorn rejected the ingest key` line on stderr.
  - Run with `OPSVORN_DEBUG=true`, which prints the configuration, every export and Opsvorn's HTTP
    errors.
  - Check that `OPSVORN_ENDPOINT` is the base URL, with no `/v1/traces` suffix.
- **A library has no spans.** The SDK must load before the library. Use `--import` or `-r`, or call
  `init()` before any other import.
  - Libraries bundled by webpack or esbuild can't be patched. Mark them as externals.
  - ESM-only packages that aren't in the supported list can be traced with `opsvorn.trace()`.
- **Data is lost on shutdown.** Call `await opsvorn.shutdown()` on `SIGTERM`.
- **Two tracers.** Don't load dd-trace or the OpenTelemetry SDK in the same process.

## Known limitations

- **Remote sampling** waits on the server's `/sampling` endpoint. Until it exists, the SDK uses the
  local sample rate.
- **Hooking:**
  - ESM modules are hooked only when the SDK is started with `--import`.
  - With `init()` from code, modules that are already loaded stay uninstrumented.
  - Packages installed under an alias aren't recognized.
- **Not instrumented yet:** HTTP/2, the OpenTelemetry metrics API, and context propagation through
  event emitters.
- **Gauges** keep only the last value in each 10 s interval.
- **Profiling:**
  - Only CPU time of the main thread is profiled: no wall time, heap or worker threads.
  - A debugger with the profiler enabled also receives the SDK's windows, and
    `console.profileEnd()` without a title ends the current window early.
- **Exception replay** (`OPSVORN_EXCEPTION_REPLAY`) is reserved and has no effect yet.
