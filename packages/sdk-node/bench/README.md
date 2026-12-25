# Overhead benchmark

Measures what `@opsvorn/sdk-node` costs a real Express app, next to the same app uninstrumented and with
Datadog's `dd-trace`.

- `app.cjs`: the app under test, an Express 5 app with no Opsvorn-specific code. `BENCH_APP=hello` answers
  `GET /hello/:name` with a small JSON body. `BENCH_APP=db` answers `GET /items/:id` with one
  PostgreSQL query through a `pg` pool.
- `sink.mjs`: a stub backend that accepts OTLP/HTTP and profile uploads (for Opsvorn) and the Datadog
  Agent's trace, telemetry and profiling endpoints (for dd-trace), discards the payloads and counts
  requests and bytes.
- `load.mjs`: a small keep-alive HTTP load generator that times responses in microseconds.
- `run.mjs`: runs everything and prints Markdown tables.

## Running it

```sh
cd packages/sdk-node
npm install --prefix ../../../bench-deps dd-trace     # any folder outside the repository
createdb opsvorn_sdk_node_bench                         # optional, for the "db" app
DATABASE_URL=postgres:///opsvorn_sdk_node_bench node bench/run.mjs --deps ../../../bench-deps
```

Without `DATABASE_URL` the "db" app is skipped. Without `--deps`, run only the uninstrumented and Opsvorn
variants with `--variants none,opsvorn`. The defaults take about 10 minutes.

| Option | Default | |
| --- | --- | --- |
| `--deps <dir>` | `BENCH_DEPS` | Folder where `npm install dd-trace` was run |
| `--apps <list>` | `hello,db` | |
| `--variants <list>` | `none,opsvorn,dd-trace` | Also `opsvorn-profiling` and `dd-trace-profiling`: the same with continuous profiling on, uploading every 10 s so that the measured phases include uploads |
| `--rounds <n>` | 3 | The tables show the median of the rounds |
| `--warmup <s>` | 5 | Unmeasured closed-loop load before measuring |
| `--duration <s>` | 10 | Length of each measured phase |
| `--connections <n>` | 32 | Connections for the closed-loop phase |
| `--rate <n>` | 500 | Requests per second for the fixed-rate phase |
| `--json <file>` | | Also write every run's raw numbers |

## Method

Each run starts a fresh app process, then:

1. Warms it up with closed-loop load.
2. **Closed loop**: 32 connections each send the next request as soon as the previous one is answered.
   This gives the maximum requests per second and the CPU time per request.
3. **Fixed rate**: 500 requests per second over 16 connections, well below saturation, which is where
   added latency shows. This gives p50, p99 and CPU use.
4. Waits 6 seconds so that both SDKs flush, then reads what the stub received.

Details:

- Both SDKs are preloaded the same way (`node -r <sdk> app.cjs`) and run with their defaults. For Opsvorn
  that means traces, logs and runtime metrics. For dd-trace it means traces, plus its telemetry and
  remote configuration requests, with runtime metrics off.
- CPU is `process.cpuUsage()` of the app, read over the IPC channel so measuring adds no requests. It
  covers every thread, so it includes the SDKs' encoding and compression.
- "Sent per request" is what the SDK sent to the stub, divided by every request the app served. Opsvorn
  sends gzip-compressed OTLP JSON straight to Opsvorn. dd-trace sends uncompressed MessagePack to a
  local Datadog Agent, which compresses it before forwarding, so that column is not what each sends
  over the internet.
- The variants run in a rotating order in each round, so a slow moment on the machine doesn't always
  hit the same one.

## Results

A run on a shared development laptop:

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

How to read it:

- **CPU per request** is the most reliable column. On hello world the SDK adds about 20 µs of CPU
  per request, which costs 11 % of the maximum throughput of an app that does nothing else. With a
  PostgreSQL query there are two spans per request (the request and the query), and the SDK adds
  about 50 µs. dd-trace with its defaults adds about twice as much in both cases.
- **At 500 requests/s**, median latency is the same for all three, within the noise. p99 is
  dominated by the machine: it was shared with other heavy jobs (a load average above 20 on 8
  cores), so differences below a few milliseconds don't show at p99.
- **Memory and startup**: the SDK adds about 20 MB of peak RSS and 20 to 30 ms of startup; dd-trace
  adds about 80 MB and 200 ms.
- **Sent per request** includes the runtime metrics the SDK sends every 10 seconds. See the note
  under Method before comparing it with dd-trace.

Where the time goes, from CPU profiles of the hello world app: AsyncLocalStorage context propagation,
encoding spans to OTLP JSON (about 3 µs per span) and compressing them (gzip level 3 in libuv's
thread pool, about 2 µs per span), the wrappers around the framework's handlers, and the extra
garbage collection all that causes. Code origin is captured once per route when the app starts, not
per request.

### Continuous profiling

```sh
node bench/run.mjs --deps ../../../bench-deps --apps hello --rounds 2 \
  --variants none,opsvorn,opsvorn-profiling,dd-trace,dd-trace-profiling
```

Node.js v20.20.0, Apple M1 Pro (8 cores), Darwin 25.2.0; 1-minute load average 38.2 at the start and 19.6 at the end. Each run: 5 s warm-up, 10 s closed loop over 32 connections, then 10 s at a fixed 500 requests/s over 16 connections. Median of 2 interleaved rounds.

**Hello world** (`GET /hello/world`)

| | Max requests/s | CPU per request | p50 at 500/s | p99 at 500/s | CPU at 500/s | Peak RSS | Startup | Sent per request |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Uninstrumented | 6,185 | 170 µs | 0.38 ms | 2.35 ms | 16.0 % | 111 MB | 265 ms | - |
| Opsvorn SDK 0.1.0 | 6,582 (+6 %) | 177 µs (+4 %) | 0.45 ms | 2.78 ms | 23.9 % | 130 MB | 165 ms | 56 B |
| Opsvorn SDK 0.1.0 + profiling | 6,236 (+1 %) | 184 µs (+9 %) | 0.48 ms | 2.89 ms | 26.3 % | 148 MB | 119 ms | 56 B |
| dd-trace 5.139.0 | 5,429 (-12 %) | 237 µs (+40 %) | 0.53 ms | 10.94 ms | 29.9 % | 239 MB | 255 ms | 1,957 B |
| dd-trace 5.139.0 + profiling | 3,984 (-36 %) | 320 µs (+88 %) | 0.52 ms | 5.24 ms | 33.7 % | 213 MB | 396 ms | 1,959 B |

The machine was about twice as loaded as for the tables above, and the two rounds of a variant
differed by up to two thirds, so only large differences mean something here: the SDK's profiler
added about 7 µs of CPU per request (+4 % over the SDK alone, within the noise) and 18 MB of memory,
the worker thread that converts profiles. dd-trace's profiler added about 80 µs (+35 %), but its
defaults are a wall-time and a heap profiler, not CPU time only. Each Opsvorn upload (one 10 s window)
was about 3.7 KB, each dd-trace upload about 34 KB.
