# @opsvorn/sdk-node

The Opsvorn SDK for Node.js. One line at startup gives you distributed traces, logs linked to those
traces, error tracking with code locations, custom metrics and Node.js runtime metrics, all sent to
Opsvorn over OTLP/HTTP. It has **zero runtime dependencies** and works with the frameworks and
clients you already use.

- **Traces**: incoming and outgoing HTTP (`http`, `https`, `fetch`), Express, Fastify, Koa,
  PostgreSQL, MySQL, Redis, with W3C `traceparent`, Datadog and B3 propagation.
- **Logs**: pino, winston and bunyan records are sent to Opsvorn with `trace_id`/`span_id`, and the
  same ids are added to the lines your app prints.
- **Errors**: thrown and rejected errors become exception events with parsed stack frames, so Opsvorn
  groups them into issues that point at your code. Uncaught exceptions and unhandled rejections
  are recorded and flushed before the process exits.
- **Metrics**: a StatsD-style API (`increment`, `gauge`, `histogram`, …) aggregated in process, plus
  runtime metrics (CPU, memory, heap spaces, event loop delay and utilization, GC pauses, handles).
- **Code origin**: every route span records the function, file and line that handled it.
- **Profiling** (opt-in): continuous CPU profiling of the main thread, uploaded every minute as
  folded stacks for flame graphs.

Requires Node.js 18.19 or newer (20 and 22 recommended).

## Quick start

1. Create an ingest key in Opsvorn: **Data sources → Ingest keys**, or the **Node.js (Opsvorn SDK)**
   guide in **Data sources → Get started**, which also fills it into the snippets.
2. Install the SDK. Your Opsvorn server hosts it, so no registry is needed:

   ```sh
   npm install https://opsvorn.example.com/sdk/node/latest.tgz
   ```

   `GET https://opsvorn.example.com/sdk/node` returns the exact version, a versioned tarball URL and
   its integrity hash. Once published to npm, it is `npm install @opsvorn/sdk-node`.

3. Start your app with the SDK loaded first:

   ```sh
   export OPSVORN_ENDPOINT=https://opsvorn.example.com
   export OPSVORN_INGEST_KEY=vgi_...
   export OPSVORN_SERVICE=checkout OPSVORN_ENV=prod OPSVORN_VERSION=1.4.2

   node --import @opsvorn/sdk-node/register server.mjs   # ES modules (Node 18.19+, 20.6+)
   node -r @opsvorn/sdk-node/register server.js          # CommonJS
   ```

   Or with `NODE_OPTIONS="--import @opsvorn/sdk-node/register"` when you can't change the command.

4. Make a few requests. The service appears under **APM → Services** within seconds, with traces,
   logs (**Logs**), errors (**APM → Errors**) and its **Runtime** tab.

### Starting from code

If you can't change the start command, initialize the SDK in the first module your app loads,
before anything else is imported:

```js
// instrument.js (CommonJS): require('./instrument') on the first line of your entry point
require('@opsvorn/sdk-node').init({ service: 'checkout', env: 'prod' });
```

```js
// instrument.mjs (ESM): node --import ./instrument.mjs server.mjs
import opsvorn from '@opsvorn/sdk-node';
opsvorn.init({ service: 'checkout', env: 'prod' });
```

`--import`/`-r` is preferred: modules imported before `init()` runs can't be instrumented (with
ESM, only modules imported after the SDK's loader hook is registered can be).

### Shutting down

The SDK never installs signal handlers, so it can't change how your app exits. Flush what is
buffered when you stop:

```js
process.on('SIGTERM', async () => {
  server.close();
  await opsvorn.shutdown(); // sends pending spans, logs and metrics (bounded by exportTimeout)
  process.exit(0);
});
```

Crashes are handled for you: on an uncaught exception or an unhandled rejection that ends the
process, the SDK records the error and delivers everything queued synchronously before Node exits.

## Configuration

Every option can be passed to `init()` or set in the environment. Precedence: `init()` options,
then `OPSVORN_*`, then `OTEL_*`, then `DD_*` variables, so existing OpenTelemetry or Datadog settings
keep working.

| Option | Environment | Default | Description |
| --- | --- | --- | --- |
| `endpoint` | `OPSVORN_ENDPOINT`, `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:3000` | Opsvorn base URL. Signals go to `/v1/traces`, `/v1/logs`, `/v1/metrics` (`OTEL_EXPORTER_OTLP_{TRACES,LOGS,METRICS}_ENDPOINT` override one signal). |
| `ingestKey` | `OPSVORN_INGEST_KEY` (or `Authorization=Bearer …` in `OTEL_EXPORTER_OTLP_HEADERS`, or a `vgi_` `DD_API_KEY`) | none | Ingest key, sent as `Authorization: Bearer`. |
| `service` | `OPSVORN_SERVICE`, `OTEL_SERVICE_NAME`, `DD_SERVICE` | package.json `name` | Service name. |
| `env` | `OPSVORN_ENV`, `deployment.environment.name` in `OTEL_RESOURCE_ATTRIBUTES`, `DD_ENV` | none | Environment (`prod`, `staging`, …). |
| `version` | `OPSVORN_VERSION`, `service.version`, `DD_VERSION` | package.json `version` | Version, used for deployment tracking. |
| `tags` | `OPSVORN_TAGS` (`k:v,k2:v2`), `OTEL_RESOURCE_ATTRIBUTES`, `DD_TAGS` | none | Extra resource attributes on every span, log and metric. |
| `sampleRate` | `OPSVORN_SAMPLE_RATE`, `OTEL_TRACES_SAMPLER`/`_ARG`, `DD_TRACE_SAMPLE_RATE` | `1` | Fraction of traces kept (0–1). Traces with errors are always kept. |
| `remoteSampling` | `OPSVORN_REMOTE_SAMPLING` | `true` | Poll `GET {endpoint}/sampling?service=…` every 60 s and use the per-service and per-operation rates when your Opsvorn server provides sampling rules (Jaeger remote sampling JSON). Falls back to `sampleRate` when the endpoint is absent. |
| `remoteConfig` | `OPSVORN_REMOTE_CONFIG` | `true` | Poll `GET {endpoint}/v1/fleet/sdk-config` every 60 s and apply the sampling rate, log level and toggles of the SDK configuration assigned to this service in **Fleet** (see [Remote configuration](#remote-configuration)). |
| `propagation` | `OPSVORN_PROPAGATION`, `OTEL_PROPAGATORS`, `DD_TRACE_PROPAGATION_STYLE` | `tracecontext,datadog` | Header styles injected into outgoing requests: `tracecontext`, `datadog`, `b3` (single header), `b3multi`, or `none`. All styles are always understood on incoming requests. |
| `logsInjection` | `OPSVORN_LOGS_INJECTION`, `DD_LOGS_INJECTION` | `true` | Add `trace_id`, `span_id`, `service`, `env`, `version` to pino, winston and bunyan records. |
| `logsCapture` | `OPSVORN_LOGS_CAPTURE` | `true` | Send pino, winston and bunyan records to Opsvorn. |
| `consoleCapture` | `OPSVORN_CONSOLE_CAPTURE` | `false` | Also send `console.*` output. |
| `runtimeMetrics` | `OPSVORN_RUNTIME_METRICS`, `DD_RUNTIME_METRICS_ENABLED` | `true` | Send runtime metrics every 10 s. |
| `profiling` | `OPSVORN_PROFILING`, `DD_PROFILING_ENABLED` | `false` | Continuous CPU profiling of the main thread (see [Continuous profiling](#continuous-profiling)). |
| `profilingInterval` | `OPSVORN_PROFILING_INTERVAL` | `60000` | How often a CPU profile is uploaded, ms (1,000 to 600,000). |
| `debugger` | `OPSVORN_DEBUGGER`, `DD_DYNAMIC_INSTRUMENTATION_ENABLED` | `false` | Log points and metric points in running processes (see [Live debugger](#live-debugger)). |
| `debuggerRedactedNames` | `OPSVORN_DEBUGGER_REDACTED_NAMES`, `DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS` | none | More names whose values the debugger hides, separated by commas. |
| `instrumentations` | `OPSVORN_INSTRUMENTATIONS`, `OTEL_NODE_ENABLED_INSTRUMENTATIONS`, `OTEL_NODE_DISABLED_INSTRUMENTATIONS`, `DD_TRACE_DISABLED_PLUGINS` | all | `http,express` enables only those; `-pino` disables one. Names: `http`, `fetch`, `express`, `fastify`, `koa`, `pg`, `mysql2`, `ioredis`, `redis`, `pino`, `winston`, `bunyan`, `console`, `otel`. |
| `middlewareSpans` | `OPSVORN_MIDDLEWARE_SPANS` | `false` | One span per Express/Koa middleware. |
| `gitRepositoryUrl`, `gitCommitSha` | `OPSVORN_GIT_REPOSITORY_URL`, `OPSVORN_GIT_COMMIT_SHA` (and `DD_GIT_*`) | detected from `.git` | Link stack frames to source. |
| `appRoot` | `OPSVORN_APP_ROOT` | nearest package.json of the entry point | Frames outside it, or in `node_modules`, are not "in app". Code paths (`opsvorn.code.path`, error frames) are relative to the git repository root, or to this directory when it is set explicitly or there is no repository. |
| `hostname` | `OPSVORN_HOSTNAME`, `DD_HOSTNAME`, `host.name` | `os.hostname()` | Host name resource attribute. |
| `flushInterval` | `OPSVORN_FLUSH_INTERVAL`, `OTEL_BSP_SCHEDULE_DELAY` | `5000` | How often finished spans and logs are sent, ms. |
| `exportTimeout` | `OPSVORN_EXPORT_TIMEOUT`, `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000` | Per-request export timeout, ms. |
| `headers` | `OTEL_EXPORTER_OTLP_HEADERS` | none | Extra headers on every export request. |
| `enabled` | `OPSVORN_ENABLED`, `OTEL_SDK_DISABLED` | `true` | `false` makes the whole SDK a no-op. |
| `debug` | `OPSVORN_DEBUG`, `DD_TRACE_DEBUG`, `OTEL_LOG_LEVEL=debug` | `false` | Print diagnostics to stderr. |
| `startupLogs` | `OPSVORN_STARTUP_LOGS` | `true` | One line at startup with the service, endpoint and integrations. |

Invalid values are ignored (with a message in debug mode) and the next source is used.
`exceptionReplay` (`OPSVORN_EXCEPTION_REPLAY`) is reserved for capturing local variables where errors
are thrown; it has no effect yet.

## Supported libraries

| Library | Versions | What you get |
| --- | --- | --- |
| `http`, `https` (server and client) | Node 18.19+ | Server spans named `METHOD /route`, client spans with the target host (Opsvorn shows it as a dependency), status codes, propagation. |
| `fetch` (undici, global) | Node 18.19+ | Client spans and propagation. |
| `express` | 4.x, 5.x (and `router` 1.x+) | Route templates (mount paths included), code origin of the route handler, errors passed to `next()`. |
| `fastify` | 4.x, 5.x | Route templates, code origin, errors from handlers and hooks. |
| `koa` (+ `@koa/router`) | koa 2.x, `@koa/router` 8+ | Route templates, code origin, thrown errors. |
| `pg` (+ `pg-pool`) | pg 8.x | Query spans with the statement, database and peer (`db.system=postgresql`). |
| `mysql2` | 2.x, 3.x | Query and execute spans. |
| `ioredis` | 4.x, 5.x | Command spans (the key is kept, other arguments become `?`). |
| `redis` (`@redis/client`) | node-redis 4.x (`@redis/client` 1.x) | Command spans, same obfuscation. |
| `pino` | 6.x and newer | Records sent to Opsvorn; ids injected into every line. |
| `winston` | 3.x | Same, including `Error` values as exception attributes. |
| `bunyan` | 1.x | Same. |
| `console` | built in | Optional capture (`OPSVORN_CONSOLE_CAPTURE=true`). |
| `@opentelemetry/api` | 1.x | Spans started through the OpenTelemetry API join Opsvorn traces. |

Instrumentation patches libraries as they are loaded through `require` or `import`. An ESM-only
package that isn't listed can still be traced with `opsvorn.trace()`.

## API

```js
const opsvorn = require('@opsvorn/sdk-node'); // or: import opsvorn from '@opsvorn/sdk-node'
```

Every function is safe to call before `init()` (or with the SDK disabled): they become no-ops.

```js
// A span around a function: ended when it returns or its promise settles; errors are recorded.
const total = await opsvorn.trace('cart.price', async (span) => {
  span.setAttributes({ 'cart.items': items.length });
  return price(items);
});

// Options: kind ('server' | 'client' | 'producer' | 'consumer' | 'internal'), attributes,
// links, startTime, root (start a new trace), parent (a span or an extracted context).
await opsvorn.trace('nightly.export', { root: true, attributes: { job: 'export' } }, runExport);

// Manual spans
const span = opsvorn.startSpan('queue.process', { kind: 'consumer', parent: opsvorn.extract(message.headers) });
try {
  await handle(message);
} catch (err) {
  span.fail(err); // records the exception and sets status ERROR
  throw err;
} finally {
  span.end();
}

opsvorn.activeSpan()?.setAttribute('customer.tier', 'gold');
opsvorn.recordException(err, { 'payment.provider': 'acme' }); // a handled error
opsvorn.inject(headers);                                       // propagation headers for a custom transport
opsvorn.withSpan(span, fn, ...args);                           // run fn with span active

await opsvorn.flush();     // send everything now
await opsvorn.shutdown();  // flush and stop
```

`getTracer(name, version)` returns an OpenTelemetry-compatible tracer (`startSpan`,
`startActiveSpan`), and spans implement the OpenTelemetry `Span` interface, so code written against
`@opentelemetry/api` keeps working. `SpanKind`, `SpanStatusCode` and `version` are exported too.

### Custom metrics

```js
opsvorn.metrics.increment('orders.placed', 1, { plan: 'pro' }); // counter (delta per interval)
opsvorn.metrics.decrement('queue.depth');
opsvorn.metrics.gauge('cache.size', cache.size, { cache: 'sessions' }); // last value wins
opsvorn.metrics.histogram('order.value', 42.5, { currency: 'USD' }); // percentiles computed in Opsvorn
opsvorn.metrics.distribution('payload.bytes', body.length); // same as histogram
opsvorn.metrics.timing('db.query', startedAt); // a Date records the ms elapsed since it
opsvorn.metrics.set('users.active', userId); // distinct values per interval
```

Tags can be an object or a `['key:value']` array. Metrics are aggregated in process and sent as
OTLP metrics every 10 s (counters as delta sums, histograms as exponential histograms), and query
like any other metric in Opsvorn (`sum:orders.placed{plan:pro}.as_count()`, `p95:order.value{*}`).

**Replacing hot-shots / node-statsd**: the methods take hot-shots' argument order, so
`client.increment(name, value, sampleRate, tags)` becomes `opsvorn.metrics.increment(name, value,
sampleRate, tags)` with no other change (the sample rate is accepted and ignored: aggregation
happens in process). `histogram`, `distribution`, `timing`, `gauge`, `set`/`unique` and
`decrement` map one to one. hot-shots' `prefix` and `globalTags` correspond to naming your
metrics and to `OPSVORN_TAGS`. No StatsD agent is needed.

### Runtime metrics

Sent every 10 s, tagged with the service, env, version and host:

| Metric | Type | Description |
| --- | --- | --- |
| `runtime.node.cpu.user`, `.system`, `.total` | gauge, % | Process CPU use over the interval (100 = one core). |
| `runtime.node.mem.rss`, `.heap_total`, `.heap_used`, `.external`, `.array_buffers` | gauge, bytes | `process.memoryUsage()`. |
| `runtime.node.mem.total`, `.free` | gauge, bytes | System memory. |
| `runtime.node.heap.total_heap_size`, `.used_heap_size`, `.heap_size_limit`, `.total_physical_size`, `.total_available_size`, `.malloced_memory`, … | gauge, bytes | `v8.getHeapStatistics()`. |
| `runtime.node.heap.size.by.space`, `.used_size.by.space`, `.available_size.by.space`, `.physical_size.by.space` | gauge, bytes | Per V8 heap space (`heap_space` tag). |
| `runtime.node.event_loop.delay` | histogram, ns | Event loop delay (query `p50`/`p99`/`max`). |
| `runtime.node.event_loop.utilization` | gauge, 0–1 | Share of time the loop was busy. |
| `runtime.node.gc.pause`, `.pause.by.type` | histogram, ns | GC pauses, overall and by `gc_type` (`scavenge`, `mark_sweep_compact`, …). |
| `runtime.node.process.active_handles`, `.active_requests`, `.active_resources` | gauge | Open handles and requests (`resource_type` tag on resources). |
| `runtime.node.process.uptime` | gauge, s | Process uptime. |

The SDK also reports its own health: `opsvorn.sdk.spans.exported`, `opsvorn.sdk.spans.dropped`,
`opsvorn.sdk.logs.exported`, `opsvorn.sdk.logs.dropped` and `opsvorn.sdk.export.errors`.

### Logs

With pino, winston or bunyan nothing needs to change: records go to Opsvorn with their level,
message, fields and the active `trace_id`/`span_id`, so **Logs** shows them on the trace and the
trace on them. `Error` values become `error.type`, `error.message` and `error.stack` attributes.
The lines your app prints get `trace_id`, `span_id`, `service`, `env` and `version` fields too, so
logs shipped by another pipeline still link to traces. Set `OPSVORN_LOGS_CAPTURE=false` to only
inject, or `OPSVORN_LOGS_INJECTION=false` to leave your lines untouched.

## Continuous profiling

Set `OPSVORN_PROFILING=true` (or `DD_PROFILING_ENABLED=true`) to see which code uses your service's
CPU time, as flame graphs in Opsvorn.

- V8's CPU profiler samples the main thread 100 times a second. A worker thread started by the SDK
  receives each profile, converts it to folded stacks and compresses it, off your event loop.
- Every minute (`OPSVORN_PROFILING_INTERVAL`) the SDK uploads the window that just ended with
  `POST {endpoint}/ingest`, in the folded text format that Pyroscope uses:
  `name=<service>.cpu{service=…,env=…,version=…,host=…}`, `from` and `until` in Unix seconds,
  `format=folded`, `sampleRate=100`, `spyName=opsvorn-node`, `units=samples`,
  `aggregationType=sum`. The ingest key is sent as the HTTP Basic password.
- Each line is one stack, root first, and its sample count:
  `processImmediate (node:internal/timers:438);tick (src/worker.js:21);spinHot (src/worker.js:6) 58`.
  A frame is `function (file:line)`, where the line is where the function starts. Application files
  are relative to the git repository root (like error frames), dependencies are shown from their
  package folder (`express/lib/router/index.js`) and Node.js internals as `node:…`. Idle time isn't
  counted; `(program)` (V8 and native code) and `(garbage collector)` are.
- The last window is uploaded when the process exits on its own and by `opsvorn.shutdown()`. It is
  lost on `process.exit()`, a crash or a signal without a handler.
- A function with a long loop that was already running hot before profiling started (during the
  first milliseconds of the app, or when you switch profiling on from **Fleet**) can be missing on
  Node.js 22 and later: V8 doesn't tell its profiler about loops it optimized while they were
  running, so their time counts for the calling function. Restart the service to see such functions.
- If your Opsvorn server doesn't accept profiles (a 404), profiling turns itself off and stderr gets
  one line saying so.

**Cost.** Starting the profiler pauses the app once, for 10 to 70 ms depending on how much code is
loaded, because V8 records all code compiled so far; with the SDK loaded first, that happens while
your app starts. After that, each window costs the main thread about 0.1 ms to start the next
profile and 2 to 4 ms to hand the finished one to the worker (measured on an Express app under
load: a minute of 4,300 samples over 485 call tree nodes). Converting and compressing happen in the
worker, which adds about 18 MB of memory. See [Overhead](#overhead) for the effect on throughput.

**How windows work.** The SDK starts and ends windows with `console.profile()` and
`console.profileEnd()` titles that start with `opsvorn-sdk-node:`. The next window starts before the
previous one ends, so V8's profiler keeps running between windows; stopping and restarting it
would pause the app for 10 to 70 ms each minute. Side effects:
- A debugger that has the profiler enabled (Chrome DevTools) also receives these profiles.
- `console.profileEnd()` without a title ends the current window early; the SDK uploads it and
  starts a new one.
- Only the main thread is profiled, not worker threads.

## Live debugger

`OPSVORN_DEBUGGER=true` lets people add log points and metric points to lines of your running service from
Opsvorn's **Live debugger** page, without a deployment or a restart. The
[guide](https://github.com/adeshinabtm/opsvorn/blob/main/docs/live-debugger.md) explains points and expressions.

- The SDK asks for points every 5 seconds (`GET {endpoint}/v1/debugger/probes`). A worker thread sets a V8
  breakpoint for each, whose condition reads the values and lets the application go on. One run costs about
  60 µs. Recording all variables stops the main thread for 0.2 to 1 ms, once a second per point at most.
- Lines that run more than 300 times a second are looked at for part of the time only.
- File names and lines are those of your original source when source maps are available.
- Expressions can't call functions, and getters and proxies are never run.
- Values with names such as `password`, `token` or `authorization` are hidden before anything leaves the
  process, as are passwords in URLs and `Bearer` credentials. Add names with `debuggerRedactedNames`.
- Only the main thread can have points, not worker threads. Points rest while another debugger is attached
  (`--inspect`).

## Remote configuration

Change the sampling rate, log level and feature toggles of running services from **Fleet** in
Opsvorn, without a deploy. Assign an SDK configuration to a service (or let Opsvorn auto-assign one):

```yaml
sampling_rate: 0.25
log_level: warn
toggles:
  capture_sql: false
  profiling: true
  new_checkout: true # your own flags
```

The SDK asks for its settings at startup and then every 60 s (or the server's `max-age`, 15 s to
1 h), with `If-None-Match`, so an unchanged configuration costs a `304`. Its own polls are never
traced. Applied within a minute:

| Setting | Effect |
| --- | --- |
| `sampling_rate` | Replaces `sampleRate`. Sampling rules from your Opsvorn server (remote sampling) still win, and traces with errors are always kept. |
| `log_level` | Records below it (`debug` < `info` < `warn` < `error`) from pino, winston, bunyan and `console.*` aren't sent to Opsvorn. Your app's own output is unchanged. |
| `toggles.capture_sql` | `false` leaves the statement out of `pg` and `mysql2` spans (`db.statement`). |
| `toggles.profiling` | Starts or stops [continuous profiling](#continuous-profiling), whatever `OPSVORN_PROFILING` says. |
| other toggles | Yours: read them with `opsvorn.toggle()`. |

When the configuration is unassigned (or the server has no SDK configurations), the local settings
apply again. A rejected key or a server error keeps the last settings, and the SDK asks again later
(after 5 minutes for a rejected key).

```js
opsvorn.toggle('new_checkout');          // false until the toggle is set
opsvorn.toggle('legacy_pricing', true);  // a default for unset toggles
opsvorn.remoteConfig();                  // { samplingRate, logLevel, toggles, config: { id, name, version } } or undefined

const unsubscribe = opsvorn.onRemoteConfig((settings) => {
  // Called when the settings change (undefined when unassigned), not with the current value.
  cache.resize(settings?.toggles.big_cache ? 10_000 : 1_000);
});
```

The settings are frozen objects. Set `OPSVORN_REMOTE_CONFIG=false` to ignore Fleet and keep only
local settings.

## Migrating

### From dd-trace

1. Replace `node -r dd-trace/init` (or `require('dd-trace').init()`) with
   `node -r @opsvorn/sdk-node/register` (or `--import` for ESM), and remove the Datadog Agent.
2. Set `OPSVORN_ENDPOINT` and `OPSVORN_INGEST_KEY`. `DD_SERVICE`, `DD_ENV`, `DD_VERSION`, `DD_TAGS`,
   `DD_TRACE_SAMPLE_RATE`, `DD_TRACE_PROPAGATION_STYLE`, `DD_LOGS_INJECTION`,
   `DD_RUNTIME_METRICS_ENABLED`, `DD_PROFILING_ENABLED`, `DD_TRACE_DISABLED_PLUGINS`, `DD_HOSTNAME`
   and `DD_GIT_*` are read when no Opsvorn setting is present.
3. Datadog propagation headers are injected by default and always understood (including 128-bit
   trace ids through `_dd.p.tid`), so traces stay connected while services move one at a time.
4. Code changes, where you used the tracer API:

   | dd-trace | Opsvorn |
   | --- | --- |
   | `tracer.trace(name, opts, fn)` | `opsvorn.trace(name, opts, fn)` |
   | `tracer.wrap(name, fn)` | `(...a) => opsvorn.trace(name, () => fn(...a))` |
   | `tracer.scope().active()` | `opsvorn.activeSpan()` |
   | `span.setTag(k, v)` / `addTags({...})` | `span.setAttribute(k, v)` / `setAttributes({...})` |
   | `span.setTag('error', err)` | `span.fail(err)` |
   | `tracer.inject(span, 'http_headers', h)` | `opsvorn.inject(h, span)` |
   | `tracer.extract('http_headers', h)` | `opsvorn.extract(h)` |
   | `tracer.dogstatsd.increment(...)` / hot-shots | `opsvorn.metrics.increment(...)` |

### From the OpenTelemetry Node SDK

1. Remove `@opentelemetry/sdk-node`, the auto-instrumentations and the exporters, and the file that
   configures them; start with `--import @opsvorn/sdk-node/register` instead.
2. `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_ENDPOINT`,
   `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER`/`_ARG`, `OTEL_PROPAGATORS`,
   `OTEL_SDK_DISABLED` and `OTEL_NODE_{ENABLED,DISABLED}_INSTRUMENTATIONS` keep working.
3. Keep `@opentelemetry/api` calls as they are: `trace.getTracer(...).startActiveSpan(...)` creates
   Opsvorn spans in the same traces as the automatic ones, and `context.with` works across both.

Opsvorn also accepts OTLP from the OpenTelemetry SDK directly, so this step is optional. The Opsvorn
SDK adds code origin, error frames, log capture, runtime metrics and remote sampling without any
dependencies.

## Overhead

Measured with `bench/` (see `bench/README.md` to reproduce): an Express app under constant load,
uninstrumented vs the Opsvorn SDK vs dd-trace, all exporting to a local stub.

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

- **Nothing shows up.** A rejected ingest key is always reported once on stderr
  (`[opsvorn] Opsvorn rejected the ingest key (HTTP 401)`): create a new key in Opsvorn. For anything
  else, run with `OPSVORN_DEBUG=true`: the SDK prints its configuration, every export and any HTTP
  error from Opsvorn. Check that the startup line lists your service and endpoint, and that
  `OPSVORN_ENDPOINT` is the Opsvorn base URL (no `/v1/traces` suffix).
- **No spans for a library.** The SDK must load before the library: use `--import`/`-r`, or
  `init()` before any other `require`/`import`. With ESM, `--import` is required. Libraries that
  are bundled (webpack, esbuild) can't be patched; mark them as externals.
- **Spans but no route names.** Routes are named from the framework's route template; requests
  that matched no route are named after the method only (`GET`).
- **Logs are missing.** The logger library must load after the SDK, like any other library. Check
  that `OPSVORN_LOGS_CAPTURE` isn't `false` and that the integration isn't disabled; `console.*`
  output is only sent with `OPSVORN_CONSOLE_CAPTURE=true`.
- **Data is lost when the process stops.** Scripts that end on their own, call `process.exit()` or
  crash are flushed for you (synchronously, for at most ~3 s). A signal without a handler kills the
  process before anything can run, so servers should call `await opsvorn.shutdown()` on `SIGTERM`
  (see [Shutting down](#shutting-down)).
- **Too much data.** Lower `OPSVORN_SAMPLE_RATE`, or the `sampling_rate` and `log_level` of the
  service's SDK configuration in **Fleet** (applied within a minute, no deploy). When your Opsvorn
  server provides sampling rules, the SDK uses them first (remote sampling). Errors are kept
  regardless of the rate.
- **Two tracers.** Don't run dd-trace or the OpenTelemetry SDK in the same process; both patch the
  same modules.

## Examples

`examples/` has two services that call each other, used by Opsvorn's own end-to-end tests and its
`dev-sdk-node` script:

- `examples/storefront.mjs`: an ES module Express 5 app with winston, calling the inventory with
  both `fetch` and `http.get`, custom metrics and a deliberate bug (unknown coupon codes).
- `examples/inventory.cjs`: a CommonJS Fastify app with pino, backed by PostgreSQL when
  `DATABASE_URL` is set (in memory otherwise), with an occasional failing dependency call, a slow
  report and a background restock job.

```sh
cd packages/sdk-node
OPSVORN_SERVICE=inventory node -r @opsvorn/sdk-node/register examples/inventory.cjs
OPSVORN_SERVICE=storefront node --import @opsvorn/sdk-node/register examples/storefront.mjs
curl -X POST localhost:14008/checkout -H 'content-type: application/json' -d '{"sku":"SKU-1001"}'
```

## License

MIT
