# Opsvorn SDK for Python

`opsvorn-sdk` instruments a Python application and sends its traces, logs, metrics, errors (with
source context and local variables), runtime metrics and, optionally, wall-clock profiles to
[Opsvorn](../../README.md) over OTLP/HTTP.

- **No dependencies.** Standard library only, CPython 3.9 to 3.13, pure Python (one wheel for every
  platform).
- **No code changes.** `opsvorn-run <your start command>` loads the SDK into every Python process the
  command starts, before your code is imported, including gunicorn and uvicorn workers.
- **Drop-in for ddtrace and OpenTelemetry users.** It reads `DD_*` and `OTEL_*` settings, speaks both
  W3C and Datadog trace headers, accepts DogStatsd-style metric calls and injects `dd.*` log fields.
- **Safe.** The SDK never raises into your application. A failure inside the SDK is caught (and
  logged with `--debug`), and the app runs as it would without it.

## Contents

- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Configuration](#configuration)
- [Supported libraries](#supported-libraries)
- [API](#api)
- [Errors, source code and local variables](#errors-source-code-and-local-variables)
- [Logs](#logs)
- [Metrics](#metrics)
- [Runtime metrics](#runtime-metrics)
- [Sampling](#sampling)
- [Profiler](#profiler)
- [Live debugger](#live-debugger)
- [Troubleshooting](#troubleshooting)
- [Overhead](#overhead)
- [Migrating from ddtrace](#migrating-from-ddtrace)
- [Migrating from the OpenTelemetry SDK](#migrating-from-the-opentelemetry-sdk)
- [Known limitations](#known-limitations)
- [Development](#development)

## Quick start

Your Opsvorn server hosts the SDK. In Opsvorn, **Data sources → Get started → Python (Opsvorn SDK)**
shows these commands with your server's address and an ingest key filled in.

```sh
# Install from your Opsvorn server (add --trusted-host <host> for a plain-http server that is not localhost)
pip install --index-url https://opsvorn.example.com/sdk/python/simple/ opsvorn-sdk

export OPSVORN_ENDPOINT="https://opsvorn.example.com"
export OPSVORN_INGEST_KEY="vgi_..."
export OPSVORN_SERVICE="checkout"
export OPSVORN_ENV="production"
export OPSVORN_VERSION="1.0.0"

# Check the connection: sends a test span, log and metric and reports what Opsvorn answered
opsvorn-run --check

# Start the app with the SDK loaded
opsvorn-run gunicorn --workers 4 --bind 0.0.0.0:8000 app:app
```

Other ways to install:

- **Pinned installs** (`requirements.txt`, lock files): `GET /sdk/python` on your Opsvorn server
  returns the versioned wheel URL; use `opsvorn-sdk @ https://opsvorn.example.com/sdk/python/opsvorn_sdk-0.2.0-py3-none-any.whl`.
- **PyPI**: the package will be published as `opsvorn-sdk` (`pip install opsvorn-sdk`).

`pip install --index-url` looks only at your Opsvorn server, so a look-alike package on PyPI cannot
stand in for the SDK.

Other ways to start the SDK, when you cannot change the start command:

```python
# First line of app.py, wsgi.py, asgi.py or manage.py, before your framework is imported:
import opsvorn_sdk.auto  # noqa: F401   (reads the same OPSVORN_* variables)

# Or configure it in code:
import os
import opsvorn_sdk

opsvorn_sdk.init(
    endpoint="https://opsvorn.example.com",
    ingest_key=os.environ["OPSVORN_INGEST_KEY"],
    service="checkout",
    env="production",
    version="1.0.0",
)
```

Servers:

```sh
opsvorn-run gunicorn --workers 4 --bind 0.0.0.0:8000 app:app      # Flask or any WSGI app
opsvorn-run uvicorn main:app --host 0.0.0.0 --port 8000 --workers 4 # FastAPI or Starlette
opsvorn-run gunicorn -k uvicorn.workers.UvicornWorker main:app      # ASGI under gunicorn
opsvorn-run gunicorn mysite.wsgi --bind 0.0.0.0:8000                # Django
opsvorn-run python manage.py runserver                              # Django development server
opsvorn-run python app.py                                           # any script
```

Each process prints one line on stderr when the SDK starts, for example:

```text
[opsvorn] opsvorn-sdk 0.2.0 (CPython 3.12.4) service=checkout env=production version=1.0.0 endpoint=https://opsvorn.example.com ingest_key=set sample_rate=remote/1.0 logs=capture+injection runtime_metrics=on
```

Send the app a request and the service shows up on Opsvorn's **APM** page within seconds.

## How it works

- `opsvorn-run` puts the SDK's `bootstrap` directory first on `PYTHONPATH` and replaces itself with
  your command (`exec`), so signals, the process ID and the exit code are your command's own. The
  `sitecustomize` module in that directory starts the SDK as the interpreter starts, then runs
  any `sitecustomize` your environment already had. Every Python process the command starts
  inherits `PYTHONPATH`, so gunicorn and uvicorn workers, `multiprocessing` children and
  subprocesses are instrumented too.
- `opsvorn-run` looks the command up on `PATH`, then in its own directory. The virtualenv does not
  need to be activated: run by its path from a Docker `CMD` or a systemd unit
  (`/opt/venv/bin/opsvorn-run python app.py`), it looks in its own directory first, so `python`,
  `gunicorn` and `uvicorn` come from the virtualenv rather than from the system's `PATH`. With a
  virtualenv activated or `opsvorn-run`'s directory on `PATH`, `PATH` order is kept.
- Integrations are applied with post-import hooks: a library is patched right after it is
  imported, or at `init()` when it was imported already. Libraries older than the supported
  minimum version are left alone.
- The active span is kept in a `contextvars` variable. It follows threads started while a span is
  active, `concurrent.futures` executors, `asyncio` tasks and `loop.run_in_executor`.
- One background thread (`opsvorn-exporter`) batches spans and logs (512 per request, or every 5
  seconds), collects metrics every 10 seconds and sends everything as gzipped OTLP/HTTP JSON to
  `/v1/traces`, `/v1/logs` and `/v1/metrics`, with the ingest key as a Bearer token. It retries
  timeouts, 408, 429 and 5xx responses with backoff (honoring `Retry-After`) and splits a batch
  the server answers with 413. Queues are bounded (2048 spans, 2048 log records); past that, new
  items are dropped and counted.
- After a fork (gunicorn `--preload`, `multiprocessing`), the child starts its own exporter and
  its own runtime metrics; the parent keeps what it had queued.
- A development server's reloader (Django's `runserver`, Werkzeug's, `uvicorn --reload`) runs
  the app in a child process and only restarts it when files change. The SDK stops in the
  reloader's process when the reloader starts, after sending what it had queued.
- At exit, the SDK flushes what is left within a 2 second budget.
- The SDK does not trace its own requests to Opsvorn.

## Configuration

Settings come from `init()` keyword arguments, then `OPSVORN_*` environment variables, then the
`OTEL_*` and `DD_*` equivalents, then defaults. In each row, the first variable that is set wins.

| Setting | Environment variables | `init()` keyword | Default |
|---|---|---|---|
| Enabled | `OPSVORN_ENABLED`, `OTEL_SDK_DISABLED` (inverted), `DD_TRACE_ENABLED` | `enabled` | `true` |
| Endpoint | `OPSVORN_ENDPOINT`, `OTEL_EXPORTER_OTLP_ENDPOINT` (a trailing `/v1/traces` is removed) | `endpoint` | `http://localhost:3000` |
| Ingest key | `OPSVORN_INGEST_KEY` | `ingest_key` | none |
| Extra headers | `OTEL_EXPORTER_OTLP_HEADERS` (`k=v,k2=v2`) | `headers` (dict) | none |
| Service | `OPSVORN_SERVICE`, `service:` in `OPSVORN_TAGS`, `OTEL_SERVICE_NAME`, `service.name` in `OTEL_RESOURCE_ATTRIBUTES`, `DD_SERVICE`, `service:` in `DD_TAGS` | `service` | inferred from the command line: `gunicorn shop.wsgi` → `shop`, `python worker.py` → `worker` |
| Environment | `OPSVORN_ENV`, `env:` in `OPSVORN_TAGS`, `deployment.environment.name` or `deployment.environment` in `OTEL_RESOURCE_ATTRIBUTES`, `DD_ENV`, `env:` in `DD_TAGS` | `env` | none |
| Version | `OPSVORN_VERSION`, `version:` in `OPSVORN_TAGS`, `service.version` in `OTEL_RESOURCE_ATTRIBUTES`, `DD_VERSION`, `version:` in `DD_TAGS` | `version` | none |
| Tags | `OPSVORN_TAGS` (`team:payments,region:eu`), `OTEL_RESOURCE_ATTRIBUTES` (`k=v,...`), `DD_TAGS`; added to every span, log and metric | `tags` (dict) | none |
| Host name | `OPSVORN_HOSTNAME`, `host.name` in `OTEL_RESOURCE_ATTRIBUTES`, `DD_HOSTNAME` | `hostname` | the machine's host name |
| Sample rate | `OPSVORN_SAMPLE_RATE`, `OTEL_TRACES_SAMPLER` + `OTEL_TRACES_SAMPLER_ARG`, `DD_TRACE_SAMPLE_RATE` | `sample_rate` | `1.0` (keep every trace) |
| Remote sampling | `OPSVORN_REMOTE_SAMPLING` | `remote_sampling` | `true` (polls `GET /sampling` every 60 s) |
| Trace headers | `OPSVORN_PROPAGATION`, `OTEL_PROPAGATORS`, `DD_TRACE_PROPAGATION_STYLE`: any of `tracecontext`, `datadog`, `b3`, `b3multi`, `none` | `propagation` | `tracecontext,datadog` |
| Log injection | `OPSVORN_LOGS_INJECTION`, `DD_LOGS_INJECTION` | `logs_injection` | `true` |
| Log capture | `OPSVORN_LOGS_CAPTURE` | `logs_capture` | `true` |
| Log capture level | `OPSVORN_LOGS_LEVEL` (`DEBUG`, `INFO`, `WARNING`, ... or a number) | `logs_level` | `INFO` |
| Runtime metrics | `OPSVORN_RUNTIME_METRICS`, `DD_RUNTIME_METRICS_ENABLED` | `runtime_metrics` | `true` |
| Profiler | `OPSVORN_PROFILING`, `DD_PROFILING_ENABLED` | `profiling` | `false` |
| Live debugger | `OPSVORN_DEBUGGER`, `DD_DYNAMIC_INSTRUMENTATION_ENABLED` | `debugger` | `false` |
| More names the debugger hides | `OPSVORN_DEBUGGER_REDACTED_NAMES`, `DD_DYNAMIC_INSTRUMENTATION_REDACTED_IDENTIFIERS` | `debugger_redacted_names` | none |
| Local variables in errors | `OPSVORN_EXCEPTION_LOCALS` | `exception_locals` | `true` |
| Redaction pattern (regular expression, case-insensitive) | `OPSVORN_REDACT` | `redact` | `pass\|secret\|token\|key\|auth\|cookie\|session\|credit\|card\|ssn\|cvv` |
| Integrations | `OPSVORN_INSTRUMENTATIONS`: `-redis,-sqlite3` turns those off, `flask,requests` turns on only those | `instrumentations` | all |
| Repository URL | `OPSVORN_GIT_REPOSITORY_URL`, `DD_GIT_REPOSITORY_URL`, `git.repository_url:` in `OPSVORN_TAGS` or `DD_TAGS` | `git_repository_url` | read from the `.git` directory |
| Commit | `OPSVORN_GIT_COMMIT_SHA`, `DD_GIT_COMMIT_SHA`, `git.commit.sha:` in `OPSVORN_TAGS` or `DD_TAGS` | `git_commit_sha` | read from the `.git` directory |
| Repository root on disk | `OPSVORN_APP_ROOT` | `app_root` | the `.git` work tree, or the working directory when only the repository URL is set |
| Debug output on stderr | `OPSVORN_DEBUG`, `OTEL_LOG_LEVEL=debug`, `DD_TRACE_DEBUG` | `debug` | `false` |
| Startup line on stderr | `OPSVORN_STARTUP_LOGS` | `startup_logs` | `true` |
| Span and log flush interval (seconds) | `OPSVORN_FLUSH_INTERVAL` | `flush_interval` | `5` |
| Metrics interval (seconds) | `OPSVORN_METRICS_INTERVAL` | `metrics_interval` | `10` |

Booleans accept `true/false`, `1/0`, `yes/no` and `on/off`. Options only `init()` takes:
`export_timeout` (10 s per request), `shutdown_timeout` (2 s), `sampling_poll_interval` (60 s),
`profiling_interval` (60 s), `max_queue_spans` (2048), `max_queue_logs` (2048), `batch_size`
(512) and `max_retries` (3).

`opsvorn-run --info` prints the resolved configuration (secrets masked), the detected repository
and commit, and each integration with its installed version and whether it is enabled.

## Supported libraries

| Library | Versions | What you get |
|---|---|---|
| Flask | 1.0+ | Server spans named after the route (`GET /orders/<int:id>`), the view function as code origin, unhandled errors recorded with locals |
| Django | 2.2+ | Server spans named after the URL pattern (`GET /orders/<int:pk>/`), the view as code origin, errors recorded before Django turns them into a 500 page |
| FastAPI | 0.60+ | Server spans named after the path template (`GET /items/{item_id}`), the endpoint as code origin, errors |
| Starlette | 0.13+ | Same as FastAPI |
| gunicorn | 19+ | WSGI server spans for any app; workers restart the exporter after the fork |
| uvicorn | 0.13+ | ASGI server spans for any app |
| wsgiref | standard library | WSGI server spans |
| requests | 2.20+ | Client spans, trace headers on outgoing requests |
| httpx | 0.18+ | Client spans for `Client` and `AsyncClient`, trace headers |
| urllib3 | 1.25+ | Client spans, trace headers |
| http.client / urllib | standard library | Client spans, trace headers |
| sqlite3 | standard library | One span per query (`db.system`, `db.statement`; parameters are never sent) |
| psycopg2 | 2.8+ | One span per query |
| psycopg | 3.0+ | One span per query, sync and async |
| redis | 3.5+ (asyncio client 4.2+) | One span per command or pipeline (the command and key are recorded; values are not) |
| logging | standard library | Records captured as logs linked to the active span, trace ids injected into records |
| multiprocessing | standard library | Children started with `fork` continue the parent's trace and flush their own spans when they exit |
| threading, concurrent.futures, asyncio | standard library | The active span follows threads, executors and tasks |

Other WSGI or ASGI apps get server spans from the server integration. Name their routes with
[`set_route()`](#middleware-and-routes) so similar requests group together.

## API

Everything below is safe to call before `init()` and when the SDK is disabled: spans become
no-ops and metrics are dropped.

### Spans

```python
from opsvorn_sdk import tracer, SpanKind, StatusCode

# Context manager or decorator; the span ends when the block or call returns
with tracer.start_as_current_span("charge-card", attributes={"order.id": order_id}) as span:
    span.set_attribute("payment.provider", "stripe")
    span.add_event("card authorized", {"amount": 42})

@tracer.start_as_current_span("load-cart")
def load_cart(user_id): ...

# ddtrace-style names work too
@tracer.wrap(resource="nightly-export")
def export(): ...

with tracer.trace("reconcile", resource="ledger") as span:
    span.set_tags({"batch": 7})

# Manual start and end (not made current)
span = tracer.start_span("background-job", kind=SpanKind.CONSUMER)
try:
    ...
except Exception as exc:
    span.record_exception(exc)
    span.set_status(StatusCode.ERROR, str(exc))
finally:
    span.end()

# Make an existing span current
with tracer.use_span(span):
    ...

opsvorn_sdk.current_span()  # the active span (or NOOP_SPAN)
opsvorn_sdk.entry_span()    # the request's server span, e.g. to tag it from deep in the code
```

`Span` has `set_attribute`, `set_attributes`, `set_tags`, `add_event`, `add_link`, `set_status`,
`record_exception`, `update_name`, `end`, `is_recording()` and `get_span_context()`. The
signatures follow the OpenTelemetry API.

### Propagation across custom transports

```python
import opsvorn_sdk

headers = {}
opsvorn_sdk.inject(headers)              # adds traceparent/tracestate and x-datadog-* headers
queue.publish(body, headers=headers)

ctx = opsvorn_sdk.extract(message.headers)   # in the consumer
with opsvorn_sdk.tracer.start_as_current_span("process-message", kind=opsvorn_sdk.SpanKind.CONSUMER, parent=ctx):
    ...
```

### Middleware and routes

`opsvorn-run` and `opsvorn_sdk.auto` need none of this. Without them, wrap the app yourself:

```python
from opsvorn_sdk import OpsvornMiddleware, OpsvornASGIMiddleware, set_route

app.wsgi_app = OpsvornMiddleware(app.wsgi_app)   # WSGI
app = OpsvornASGIMiddleware(app)                 # ASGI

def handler(request):
    set_route("/users/{id}", handler)  # names the server span GET /users/{id}, with handler as code origin
```

### Flush and shutdown

`opsvorn_sdk.flush(timeout=5)` sends everything queued so far and returns `False` if the timeout
expired first. Use it at the end of short scripts, serverless handlers and task runners that exit
without running `atexit`. `opsvorn_sdk.shutdown()` flushes and stops the SDK; it also runs at
exit. `opsvorn_sdk.is_enabled()` and `opsvorn_sdk.config()` describe the running SDK.

## Errors, source code and local variables

An exception that leaves a span is recorded on it as an `exception` event with the type, message,
the standard traceback text and `opsvorn.exception.frames`: a JSON list of frames, outermost call
first. Each frame has the function, file, line, module, whether it is your code (`in_app`), the
path relative to the repository root, 2 lines of source context around the line, and, for the 5
innermost frames of your code, the local variables.

Opsvorn's error tracking shows them as a structured stack trace: your frames expanded and library
frames collapsed, the source context with the failing line highlighted, a table of locals per
frame, and links from each frame to the file at the deployed commit on GitHub, GitLab, Bitbucket,
Azure DevOps or Gitea. Chained exceptions (`raise ... from ...` and exceptions raised while handling
another) appear in order.

- **Your code.** Files outside the standard library, `site-packages`, `dist-packages`, the
  environment's scripts directory (console scripts such as `bin/gunicorn`) and the SDK.
- **Repository links.** These need the repository URL and commit. The SDK reads them from the
  `.git` directory, without running `git`. Where there is no `.git` (Docker images), set
  `OPSVORN_GIT_REPOSITORY_URL` and `OPSVORN_GIT_COMMIT_SHA`, for example
  `--build-arg GIT_COMMIT_SHA=$(git rev-parse HEAD)` in the build. They are sent as the
  resource attributes `vcs.repository.url.full` and `vcs.ref.head.revision`. Credentials in the
  URL are removed.
- **Limits.** Values are shortened to 200 characters, with at most 30 variables per frame,
  nesting depth 3 and 10 items per container. The first 10 and last 50 frames of a deep stack
  are kept, and the whole list stays under 24 KB.
- **Redaction.** A variable or dictionary key whose name matches the redaction pattern is
  replaced with `[redacted]`. So are `name=value` pairs with a matching name inside strings (query
  strings, cookies, connection strings), and `user:password@` in URLs. A WSGI `environ` keeps
  only its request keys, and `os.environ` is summarized. A `__repr__` that raises does not break
  anything. Set `OPSVORN_EXCEPTION_LOCALS=false` to send no locals at all.
- **Uncaught exceptions.** An exception that reaches `sys.excepthook`, `threading.excepthook` or
  the asyncio loop's exception handler, and was not already recorded, is recorded on an
  `uncaught_exception` span that is always kept. The original hook then runs unchanged: the
  traceback is printed and the exit code is the same.
- **Code origin.** Server spans from Flask, Django, FastAPI and Starlette carry the handler's
  `code.function`, `code.namespace`, `code.file.path` and `code.line.number`. Opsvorn's span panel
  links them to the repository the same way.

## Logs

**Capture.** With `OPSVORN_LOGS_CAPTURE` on (the default), every `logging` record at or above
`OPSVORN_LOGS_LEVEL` (`INFO`) is sent to Opsvorn as an OTLP log record with:

- the trace and span ids of the active span
- the logger name and the source location
- `extra` fields as attributes
- the exception type, message and traceback for `logger.exception()`. A record for an exception
  that already ended a span is linked to that span, so a server that logs the error after
  closing the request (uvicorn's `Exception in ASGI application`) stays linked to the failed
  request.

The SDK hooks logging's handler dispatch instead of adding a handler, so your handlers, formats
and `logging.basicConfig()` behave exactly as before. Loggers with `propagate = False` are
captured too. Log Explorer shows the records with a link to their trace, and the trace view shows
the logs of each span.

**Injection.** With `OPSVORN_LOGS_INJECTION` on (the default), every record gets these attributes,
usable in format strings and JSON formatters:

| Field | Value |
|---|---|
| `trace_id` | 32 hex characters (`0` outside a span) |
| `span_id` | 16 hex characters (`0` outside a span) |
| `service`, `env`, `version` | the configured values |
| `dd.trace_id`, `dd.span_id`, `dd.service`, `dd.env`, `dd.version` | the names ddtrace uses, so existing format strings keep working (`dd.trace_id` is 32 hex characters like ddtrace's 128-bit ids, `dd.span_id` is decimal) |

```python
logging.basicConfig(format="%(asctime)s %(levelname)s [trace_id=%(trace_id)s span_id=%(span_id)s] %(message)s")
```

Values passed in `extra` take precedence over the injected ones. For structlog, loguru or
hand-written JSON, `opsvorn_sdk.correlation_fields()` returns `trace_id`, `span_id`, `service`,
`env` and `version` as a dict. `opsvorn_sdk.OpsvornHandler` is the capture handler, if you prefer to
attach it yourself with `OPSVORN_LOGS_CAPTURE=false`.

## Metrics

`opsvorn_sdk.metrics` takes the same calls as DogStatsd. Values are aggregated in the process and
sent every 10 seconds: counters as delta sums, gauges as the interval's last value, and
histograms, distributions and timings as exponential histograms. Opsvorn computes percentiles from
the histogram buckets, so p50 and p99 are not averages of averages.

```python
from opsvorn_sdk import metrics

metrics.increment("checkout.orders", tags={"plan": "pro"})
metrics.decrement("cart.items", 2, tags=["region:eu"])          # Datadog-style "k:v" tags work too
metrics.count("emails.sent", 25)
metrics.gauge("queue.depth", len(queue))
metrics.histogram("payload.bytes", len(body))
metrics.distribution("checkout.amount", total)
metrics.timing("db.lookup", elapsed_ms)                          # milliseconds

@metrics.timed("pricing.compute")                                # milliseconds; use_ms=False for seconds
def compute(): ...

with metrics.timed("pricing.compute", tags={"plan": "pro"}):
    ...
```

**Replacing DogStatsd.** Change `from datadog import statsd` to
`from opsvorn_sdk import metrics as statsd`. `increment`, `decrement`, `count`, `gauge`, `histogram`,
`distribution`, `timing` and `timed` keep their signatures. One default differs: `timed` records
milliseconds, where DogStatsd records seconds unless `use_ms=True`; pass `use_ms=False` to keep
seconds. `sample_rate` is accepted and ignored, because every call is counted in-process. No
StatsD agent is needed.

**Limits.** Each process keeps at most 2000 series (name and tag combinations) per 10-second
interval and 32 tags per call. New series past the limit are dropped for the rest of the interval
(logged with `--debug`).

## Runtime metrics

With `OPSVORN_RUNTIME_METRICS` on (the default), each process reports these metrics every 10
seconds. Every point carries `process.pid`, so the workers of a pre-fork server stay separate
series. The names follow Datadog's Python runtime metrics where those exist.

| Metric | Unit | Meaning |
|---|---|---|
| `runtime.python.cpu.time.user`, `runtime.python.cpu.time.sys` | s | CPU time used during the interval |
| `runtime.python.cpu.percent` | % | CPU use during the interval (100 = one core) |
| `runtime.python.cpu.ctx_switch.voluntary`, `.involuntary` | switches | Context switches during the interval (Unix) |
| `runtime.python.mem.rss` | bytes | Resident memory |
| `runtime.python.thread_count` | threads | Live threads |
| `runtime.python.open_file_descriptors` | descriptors | Open file descriptors (Linux and macOS) |
| `runtime.python.gc.count.gen0`, `gen1`, `gen2` | objects | Objects tracked per GC generation |
| `runtime.python.gc.collections.gen0`, `gen1`, `gen2` | collections | Collections per generation during the interval |
| `runtime.python.gc.pause.time`, `runtime.python.gc.pause.max` | ms | Total and longest GC pause during the interval |
| `runtime.python.gc.pause.duration` | ms | GC pause histogram (percentiles) |

## Sampling

Every trace is kept by default. With `OPSVORN_SAMPLE_RATE=0.25`, a quarter of the traces that
start in this service are kept. Services that receive a trace follow the caller's decision, so
traces stay complete across services. The decision uses the W3C consistent-probability rule
(`tracestate: ot=th:...`), so every SDK that follows the rule keeps the same traces. Datadog
headers carry the decision too.

- **Errors are always kept.** If any span of a trace's local part ends with an error, that part
  is exported even when the trace was sampled out.
- **Remote sampling.** The SDK polls Opsvorn's `GET /sampling?service=<service>&env=<env>` every
  60 seconds. A rate set in Opsvorn (per service and environment, or per endpoint such as
  `GET /health`) takes precedence over the local rate. If Opsvorn cannot be reached, the last answer stays in force.
  `OPSVORN_REMOTE_SAMPLING=false` turns polling off.
- **Adjusted counts.** Spans carry the rate they were sampled at, so Opsvorn's request counts and
  rates stay correct.

## Profiler

`OPSVORN_PROFILING=true` starts a wall-clock sampling profiler. A background thread samples the
stack of every application thread about 100 times a second with `sys._current_frames()`.

- **Where profiles go.** Every 60 seconds, and once more at exit, it sends a gzipped pprof
  profile to Opsvorn's profile intake: `POST /ingest?name=<service>.wall{service_name,env,version,host}&format=pprof&spyName=pyspy`
  (`pyspy` is how Pyroscope servers, Opsvorn included, recognize a Python profile). The profile has a
  sample count and the wall-clock time between samples, in nanoseconds. Opsvorn shows it under
  **Profiler**, and per request in the **Code hotspots** tab of a span.
- **Labels.** Each sample has the thread id and name. When the thread was serving a request, it
  also has `span id`, `local root span id` and `trace endpoint` (the request's span name). Opsvorn
  can then show the code that ran during a request and the slowest code per endpoint.
- **asyncio.** On Python 3.12+, threads running an asyncio event loop are attributed to the
  running task's span. On older versions those samples have no span labels.
- **Limits.** Stacks deeper than 128 frames keep their innermost frames. One profile holds up to
  about 20,000 distinct stacks. The SDK's own threads are not sampled.

## Live debugger

`OPSVORN_DEBUGGER=true` lets people add log points and metric points to lines of your running service from
Opsvorn's **Live debugger** page, without a deployment or a restart. It needs Python 3.12 or newer. The
[guide](https://github.com/adeshinabtm/opsvorn/blob/main/docs/live-debugger.md) explains points and expressions.

- The SDK asks for points every 5 seconds and watches their lines with `sys.monitoring`. Lines without a
  point run at full speed. A message costs about 3 µs per run, recording all variables about 150 µs, once a
  second per point at most.
- Lines that run more than 300 times a second are looked at for part of the time only.
- Properties, `__getattr__`, `__len__` and other code of your application are never run to read a value.
- Values with names such as `password`, `token` or `authorization` are hidden before anything leaves the
  process, as are passwords in URLs and `Bearer` credentials. Your own `OPSVORN_REDACT` pattern applies too.
- Processes forked by gunicorn or Celery each take their own points.
- `sys.monitoring` is shared: the debugger uses a free tool number and says so when there is none.

## Troubleshooting

**Nothing shows up in Opsvorn.**
1. Run `opsvorn-run --check` with the same environment as the app. It prints the endpoint and
   service it uses, sends a test span, log and metric, and reports the HTTP status Opsvorn
   answered: `401` means the ingest key is wrong, and a connection error means `OPSVORN_ENDPOINT`
   is wrong or unreachable from that machine.
2. Look for the `[opsvorn] opsvorn-sdk ...` line on stderr when each process starts. No line means
   the SDK did not load: the command was not started through `opsvorn-run`, or a launcher cleared
   `PYTHONPATH`. In that case, use `import opsvorn_sdk.auto` instead.
3. Run with `opsvorn-run --debug ...` (or `OPSVORN_DEBUG=true`) to log what the SDK does: integrations
   applied, sampling decisions, export results and retries.

**`opsvorn-run --info`** prints the resolved configuration and, for each integration, whether the
library is installed and supported.

**Spans are named `GET /users/123` instead of `GET /users/{id}`.** The framework is not one of
the supported ones; call [`set_route()`](#middleware-and-routes) in the handler.

**uWSGI.** uWSGI disables threads by default, and the SDK exports from a background thread.
Start it with `--enable-threads`. With pre-forking, also use `--lazy-apps`, so each worker
imports the app (and starts the SDK) after the fork. uWSGI has not been tested yet.

**The startup line is printed twice** by development servers that restart when files change
(Django's `runserver`, `flask run --debug`, `uvicorn --reload`). They serve requests from a
child process, and the parent only restarts it. The SDK stops in the parent once the reloader
starts, so the service shows one process.

**An existing `sitecustomize`** keeps working: `opsvorn-run` runs it after starting the SDK.

**Turning the SDK off** without changing the start command: `OPSVORN_ENABLED=false`. Every SDK
call then becomes a no-op.

## Overhead

`bench/` holds an overhead benchmark: a Flask app served by gunicorn (one gthread worker, four
threads) where each request runs one SQLite query and logs one line, driven by four keep-alive
client processes. It compares the app uninstrumented, with the Opsvorn SDK and with ddtrace, each
exporting to a local stub that answers every request with 200.

- **Opsvorn SDK** is the default configuration: traces, log capture and injection, runtime metrics.
- **Opsvorn SDK, traces only** turns off log capture and runtime metrics. It is the closest match to
  ddtrace's defaults.
- **+ profiler** adds the wall-clock profiler (`OPSVORN_PROFILING=true`, `DD_PROFILING_ENABLED=true`).

Results: median of 3 rounds, 10 seconds per mode. Python 3.13.11, Flask 3.1.3, gunicorn 27.0.1,
opsvorn-sdk 0.1.0 and ddtrace 4.17.3 with default settings, on macOS 26.2 with 8 cores (Apple
silicon).

| Mode | Requests/s | Worker CPU per request (µs) | p50 (ms) | p99 (ms) | Worker RSS (MB) |
|---|---|---|---|---|---|
| Uninstrumented | 365 | 2863 | 10.49 | 21.66 | 33.4 |
| Opsvorn SDK | 266 (-27%) | 3431 (+20%) | 12.68 (+2.19) | 41.12 (+19.46) | 45.2 (+11.8) |
| Opsvorn SDK, traces only | 310 (-15%) | 3437 (+20%) | 12.20 (+1.71) | 34.61 (+12.95) | 44.1 (+10.7) |
| Opsvorn SDK + profiler | 261 (-28%) | 3576 (+25%) | 13.59 (+3.10) | 42.44 (+20.78) | 47.0 (+13.6) |
| ddtrace | 187 (-49%) | 4808 (+68%) | 19.65 (+9.16) | 56.81 (+35.15) | 56.9 (+23.6) |
| ddtrace + profiler | 170 (-53%) | 5511 (+92%) | 20.47 (+9.98) | 63.18 (+41.52) | 63.8 (+30.4) |

The machine was heavily loaded by other work during the run (load average 40 to 56 on 8 cores).
That inflates every absolute number: an uninstrumented request costs far less than 2.9 ms of CPU
on an idle machine. Requests per second and latency are the noisiest columns. Worker CPU per
request is the steadiest one, and in every round each Opsvorn mode used less CPU per request than
ddtrace: 3095 to 3716 µs, against 4690 to 4895 µs for ddtrace and 2835 to 2992 µs uninstrumented.

To run it: create a virtualenv with `flask` and `gunicorn` (add `ddtrace` to compare), then run
`python bench/bench.py --python /path/to/venv/bin/python` from this directory. `--help` lists the
options. Run it on an otherwise idle machine; on a busy one, compare worker CPU per request
rather than requests per second.

`bench/micro.py` measures what each SDK call costs, with no dependencies: 20,000 calls per
operation, exported to a stub collector in a child process, and it checks that the collector
received every span, log record and counter increment. "App thread" is the CPU spent in the
calling thread. "Process" adds the exporter thread's share: encoding, compressing and sending.
Python 3.13.11 on the same loaded machine (load average 34):

| Operation | App thread CPU per call (µs) | Process CPU per call (µs) |
|---|---|---|
| `log.info()` without the SDK, for comparison | 8.7 | 8.7 |
| Span: start, 4 attributes, end | 14.4 | 44.4 |
| `log.info()` captured inside a span | 31.6 | 50.7 |
| `metrics.increment()` | 3.9 | 3.9 |
| `metrics.histogram()` | 5.0 | 5.0 |

One core exports about 33,000 spans per second (30 µs of CPU per span). Metrics are aggregated
in process, so their cost does not grow with the call rate. On Python 3.9 every operation,
including the uninstrumented `log.info()`, took about twice as long.

`bench/intake.py` measures how fast an Opsvorn server accepts one process's spans: rounds of traces
of four spans, each round flushed until Opsvorn has answered. Set `OPSVORN_ENDPOINT` and
`OPSVORN_INGEST_KEY` to the server to measure. A development server on the same loaded machine,
keeping data in memory, accepted 20,000 spans at about 1,950 per second over one connection
(50 requests of about 400 spans), with none lost.

## Migrating from ddtrace

1. Uninstall `ddtrace` and install `opsvorn-sdk`.
2. Replace `ddtrace-run` with `opsvorn-run`, or `import ddtrace.auto` with `import opsvorn_sdk.auto`.
3. Point the SDK at Opsvorn: `OPSVORN_ENDPOINT` and `OPSVORN_INGEST_KEY`. The Datadog Agent is not
   involved.

| ddtrace | Opsvorn SDK |
|---|---|
| `DD_SERVICE`, `DD_ENV`, `DD_VERSION`, `DD_TAGS`, `DD_HOSTNAME` | Read as they are (`OPSVORN_*` takes precedence) |
| `DD_TRACE_SAMPLE_RATE`, `DD_TRACE_ENABLED`, `DD_TRACE_DEBUG` | Read as they are |
| `DD_LOGS_INJECTION`, `DD_RUNTIME_METRICS_ENABLED`, `DD_PROFILING_ENABLED` | Read as they are |
| `DD_TRACE_PROPAGATION_STYLE` | Read as it is; both W3C and Datadog headers are sent and accepted by default |
| `DD_GIT_REPOSITORY_URL`, `DD_GIT_COMMIT_SHA` | Read as they are |
| `tracer.trace(name, resource=, span_type=)`, `@tracer.wrap()` | Same calls on `opsvorn_sdk.tracer` |
| `span.set_tag(k, v)`, `span.set_tags({...})` | `span.set_attribute(k, v)`, `span.set_tags({...})` |
| `span.error = 1` | `span.set_status(StatusCode.ERROR)` or `span.record_exception(exc)` |
| `tracer.current_span()`, `tracer.current_root_span()` | `tracer.current_span()`, `tracer.entry_span()` |
| `from datadog import statsd` | `from opsvorn_sdk import metrics as statsd` (`timed` records milliseconds by default) |
| `dd.trace_id`, `dd.span_id` in log formats | Injected as before: `dd.trace_id` as 32 hex characters (ddtrace's format for 128-bit ids), `dd.span_id` in decimal |

The SDK sends and accepts Datadog trace headers, so trace ids and sampling decisions carry across
services still on ddtrace and services already on the Opsvorn SDK while you switch them one at a
time.

## Migrating from the OpenTelemetry SDK

1. Replace `opentelemetry-instrument` with `opsvorn-run`, and remove the `opentelemetry-*`
   packages, or keep them for code you do not migrate (see below).
2. The SDK reads `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_EXPORTER_OTLP_ENDPOINT`,
   `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER` with `OTEL_TRACES_SAMPLER_ARG`,
   `OTEL_PROPAGATORS`, `OTEL_SDK_DISABLED` and `OTEL_LOG_LEVEL=debug`. Add `OPSVORN_INGEST_KEY`, or
   keep the key in `OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer <key>`.
3. Manual spans: `opsvorn_sdk.tracer` has the same `start_as_current_span`, `start_span` and
   `use_span` signatures as an OpenTelemetry tracer, and `SpanKind`, `StatusCode`, `Span` methods
   and attribute names match. In most code, replacing
   `trace.get_tracer(__name__)` with `opsvorn_sdk.tracer` is the whole change.

W3C trace context keeps traces connected with services that stay on OpenTelemetry. The SDK does
not bridge the OpenTelemetry API: spans that code creates through `opentelemetry.trace` (yours or
a library's) are not part of Opsvorn's traces unless the OpenTelemetry SDK exports them too. To send
an OpenTelemetry-instrumented app to Opsvorn without switching, use the "OpenTelemetry SDK" guide
in Opsvorn.

## Known limitations

- **OpenTelemetry API.** There is no bridge (see above).
- **Thread pools.**
  - `multiprocessing.pool.ThreadPool` tasks do not inherit the active span; use
    `concurrent.futures.ThreadPoolExecutor`.
  - Worker threads that run code through `contextvars.Context.run` (anyio, asgiref) can
    attribute profiler samples to a span that is still open on that thread.
- **asyncio and the profiler.** Before Python 3.12, the profiler cannot attribute samples on
  asyncio event-loop threads to spans.
- **Python versions.** Free-threaded builds (3.13t) and Python 3.14 have not been tested.
- **uWSGI** has not been tested (see [Troubleshooting](#troubleshooting)).
- **Task queues.** Celery, RQ and Dramatiq tasks are not instrumented yet. Use
  `opsvorn_sdk.inject`/`extract` to carry the trace across the queue.
- **Header propagation.** `http.client` always sends `traceparent`, even when `tracecontext` is
  not among the configured styles.
- **Error stacks under wsgiref.** Exceptions raised in a plain `wsgiref` server include the SDK's
  WSGI wrapper frames in the stack.
- **Werkzeug.** Request logs from Werkzeug's development server are written after the request
  span ends, so they are not linked to it.
- **`dd.trace_id` format.** It is injected as 32 hex characters, like current ddtrace releases
  log 128-bit trace ids. A log pipeline that expects the older 64-bit decimal form needs its
  parsing rule updated.

## Development

```sh
cd sdks/python
python3 -m unittest discover -s tests -t .     # the SDK's tests (framework tests skip when the framework is missing)
python3 bench/bench.py --help                  # overhead benchmark
python3 bench/micro.py                         # per-call cost of spans, logs and metrics
python3 bench/intake.py                        # spans per second an Opsvorn server accepts (needs OPSVORN_ENDPOINT)
```

The Opsvorn server builds the wheel from this directory on demand (`apps/server/src/sdk/python.ts`)
and serves it at `/sdk/python`, so there is no separate build step. `OPSVORN_SDK_PYTHON_DIR`
points the server at another copy of the source.

`apps/server/scripts/dev-sdk-python.ts` runs Opsvorn in memory on port 4009 with the two example
services (`examples/pricing.py` and `examples/checkout.py`) started through the launcher and a
traffic loop, so traces, errors, logs and runtime metrics show up straight away. Build the web app
first (`pnpm build` at the repository root), then:

```sh
pnpm --filter @opsvorn/server exec tsx scripts/dev-sdk-python.ts
OPSVORN_PYTHON=path/to/venv/bin/python pnpm --filter @opsvorn/server exec tsx scripts/dev-sdk-python.ts   # checkout runs on Flask
DEV_SDK_PYTHON_SERVICES=0 pnpm --filter @opsvorn/server exec tsx scripts/dev-sdk-python.ts             # only Opsvorn, for your own app
```

It prints the sign-in and the ingest key. Everything is in memory and is gone when it stops.
