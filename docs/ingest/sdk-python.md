# Opsvorn SDK for Python

`opsvorn-sdk` (import name `opsvorn_sdk`) is Opsvorn's own SDK for Python 3.9 and newer. It instruments
an app when it starts, with no code changes, and sends Opsvorn:

- traces;
- logs linked to their traces;
- custom metrics with the DogStatsD API;
- errors with source code and local variables;
- Python runtime metrics;
- wall-clock profiles (optional).

It has no dependencies, and every Opsvorn server hosts it.

This page covers setup and how the SDK's data maps to Opsvorn. The SDK's own guide covers the API,
every setting, the supported libraries and versions, and migrating from ddtrace or OpenTelemetry:
[`sdks/python/README.md`](../../sdks/python/README.md). In the app, **Data sources → Get
started → Python** has the same setup steps with your server's URL and an ingest key filled in.

## Setup

### 1. Install

Install the SDK from your Opsvorn server's package index:

```sh
pip install --index-url https://opsvorn.example.com/sdk/python/simple/ opsvorn-sdk
```

- The index lists only `opsvorn-sdk`, and pip looks only at that index. A look-alike package on PyPI
  cannot stand in for the SDK.
- pip refuses plain `http://` indexes on other hosts. For one, add
  `--trusted-host opsvorn.example.com`.
- For pinned installs (requirements files, lock files), use the versioned wheel URL that
  `GET /sdk/python` returns:
  `opsvorn-sdk @ https://opsvorn.example.com/sdk/python/opsvorn_sdk-0.2.0-py3-none-any.whl`.
- `pip install opsvorn-sdk` from PyPI will work once the package is published there.

### 2. Configure

Create an ingest key in **Data sources → Ingest keys**, then set:

```sh
export OPSVORN_ENDPOINT="https://opsvorn.example.com"
export OPSVORN_INGEST_KEY="vgi_..."
export OPSVORN_SERVICE="checkout"
export OPSVORN_ENV="production"
export OPSVORN_VERSION="1.4.2"
```

- Everything else has a default. The README's
  [Configuration](../../sdks/python/README.md#configuration) section lists every setting.
- The SDK also reads the OpenTelemetry variables (`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES`,
  `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_TRACES_SAMPLER` and
  `OTEL_TRACES_SAMPLER_ARG`, and others).
- It also reads the ddtrace variables (`DD_SERVICE`, `DD_ENV`, `DD_VERSION`, `DD_TAGS`,
  `DD_TRACE_SAMPLE_RATE`, and others). `OPSVORN_*` settings win.

### 3. Start the app through `opsvorn-run`

```sh
opsvorn-run gunicorn --workers 4 --bind 0.0.0.0:8000 app:app
opsvorn-run uvicorn main:app --host 0.0.0.0 --port 8000
opsvorn-run python manage.py runserver
```

- `opsvorn-run` starts the SDK in every Python process the command launches, before the app's code
  is imported. That includes gunicorn and uvicorn workers.
- Forked workers (`gunicorn --preload`, `multiprocessing`) restart the exporter on their own.
- Development servers that restart when files change (Django's `runserver`, `flask run --debug`,
  `uvicorn --reload`) serve requests from a child process, so the startup line is printed twice.
  The parent process only restarts the child; the SDK stops there once the reloader starts, so
  Opsvorn sees one process.
- The command is looked up on `PATH`, then next to `opsvorn-run`. A virtualenv does not have to be
  activated: started by its path, as in `/opt/venv/bin/opsvorn-run python app.py` from a Docker
  `CMD` or a systemd unit, `opsvorn-run` looks in its own `bin` directory first, so `python`,
  `gunicorn` and `uvicorn` are the virtualenv's rather than the system's. With a virtualenv
  activated (`VIRTUAL_ENV` set) or `opsvorn-run`'s directory on `PATH`, `PATH` order is kept.
- When you cannot change the start command, put `import opsvorn_sdk.auto` on the first line of the
  entry point. To configure the SDK in code instead, call `opsvorn_sdk.init(service=..., ...)`.

### 4. Verify

```sh
opsvorn-run --check
```

`--check` starts the SDK with the same environment as the app. It sends a test span, log and
metric and prints whether Opsvorn accepted them:

```text
$ opsvorn-run --check
endpoint:    https://opsvorn.example.com
service:     checkout
ingest key:  set
result:      OK, telemetry accepted in 60 ms
```

When something is wrong, the last line gives Opsvorn's answer (or the network error) and the
command exits with status 1:

```text
ingest key:  set
result:      FAILED (HTTP 401 Invalid or revoked ingest key)
```

`ingest key: MISSING (set OPSVORN_INGEST_KEY)` means there is no key in `OPSVORN_INGEST_KEY` and no
key header in `OTEL_EXPORTER_OTLP_HEADERS`; `--check` then fails with `HTTP 401 Missing API key`.

Then:

1. Send the app a request. The service shows up on the APM page within seconds.
2. Its logs appear in the Log Explorer, linked to their traces.
3. Errors are grouped into issues under **APM → Errors**.
4. Python runtime metrics appear on the service's **Runtime** tab.

Each process also prints one line on stderr when it starts, such as
`[opsvorn] opsvorn-sdk 0.2.0 (CPython 3.12.4) service=checkout env=prod endpoint=https://opsvorn.example.com ingest_key=set ...`
(`OPSVORN_STARTUP_LOGS=false` turns this off).

### Docker and Kubernetes

Install the SDK in the image and start the server through `opsvorn-run`:

```dockerfile
RUN pip install --no-cache-dir --index-url https://opsvorn.example.com/sdk/python/simple/ opsvorn-sdk
ARG GIT_COMMIT_SHA
ENV OPSVORN_ENDPOINT="https://opsvorn.example.com" \
    OPSVORN_SERVICE="checkout" \
    OPSVORN_GIT_REPOSITORY_URL="https://github.com/acme/checkout" \
    OPSVORN_GIT_COMMIT_SHA="$GIT_COMMIT_SHA"
CMD ["opsvorn-run", "gunicorn", "--bind", "0.0.0.0:8000", "app:app"]
```

- An image has no `.git` directory. `OPSVORN_GIT_REPOSITORY_URL` and `OPSVORN_GIT_COMMIT_SHA` link
  stack traces to your repository at the deployed commit. Outside containers, the SDK reads both
  from the app's `.git` directory.
- Pass the ingest key at run time, not in the image. In Kubernetes, read `OPSVORN_INGEST_KEY` from a
  Secret with `valueFrom.secretKeyRef`.
- To tag every span, log and metric with the pod, use `OTEL_RESOURCE_ATTRIBUTES`. For example:
  `k8s.pod.name=$(POD_NAME),k8s.namespace.name=$(POD_NAMESPACE)`, with both variables set from
  the downward API.

The Get started guide has a complete Dockerfile and Deployment snippet.

### Coming from ddtrace or OpenTelemetry

- **ddtrace.** Replace `ddtrace-run` with `opsvorn-run`, or `import ddtrace.auto` with
  `import opsvorn_sdk.auto`.
  - The `DD_*` settings keep working.
  - The SDK sends and accepts Datadog trace headers, so traces stay connected with services still
    on ddtrace.
  - `opsvorn_sdk.metrics` takes the same calls as DogStatsD.
  - `tracer.trace()` and `@tracer.wrap()` work as they do in ddtrace.
- **OpenTelemetry.** Replace `opentelemetry-instrument` with `opsvorn-run`. `opsvorn_sdk.tracer` has
  the same span API as an OpenTelemetry tracer, and W3C trace context keeps traces connected with
  services that stay on OpenTelemetry.

See [Migrating from ddtrace](../../sdks/python/README.md#migrating-from-ddtrace) and
[Migrating from the OpenTelemetry SDK](../../sdks/python/README.md#migrating-from-the-opentelemetry-sdk).

## What the SDK sends

All requests go to `OPSVORN_ENDPOINT` from one background thread per process:

| Request | When | Body |
|---|---|---|
| `POST /v1/traces` | Every 5 s (`OPSVORN_FLUSH_INTERVAL`), or as soon as 512 spans are queued, and at exit | OTLP/JSON `ExportTraceServiceRequest`, gzip |
| `POST /v1/logs` | Same as traces | OTLP/JSON `ExportLogsServiceRequest`, gzip |
| `POST /v1/metrics` | Every 10 s (`OPSVORN_METRICS_INTERVAL`) and at exit | OTLP/JSON `ExportMetricsServiceRequest`, gzip, delta temporality |
| `GET /sampling?service=<service>&env=<env>` | At start, then every 60 s (longer if `Cache-Control: max-age` says so), with `If-None-Match` | None. The answer is Jaeger remote sampling JSON. |
| `POST /ingest?name=<service>.wall{service_name=..,env=..,version=..,host=..}&from=&until=&format=pprof&spyName=pyspy&sampleRate=100` | Every 60 s with `OPSVORN_PROFILING=true`, and at exit | gzipped pprof, `Content-Type: application/octet-stream` |
| `GET /v1/debugger/probes?service=<service>&instance=…` | Every 5 s with `OPSVORN_DEBUGGER=true` (see [Live debugger](../live-debugger.md)), with `If-None-Match` | None |
| `POST /v1/debugger/status`, `POST /v1/debugger/snapshots` | With `OPSVORN_DEBUGGER=true`: when the state of a point changes, and every second while records are waiting | JSON: up to 100 states, up to 50 records |

**Headers.** Every request carries:

- `Authorization: Bearer <OPSVORN_INGEST_KEY>`;
- `User-Agent: opsvorn-sdk-python/<version>`;
- any headers from `OTEL_EXPORTER_OTLP_HEADERS`.

OTLP requests also send `Content-Type: application/json` and `Content-Encoding: gzip`.

**Retries.**

- `408`, `429`, `5xx`, timeouts and connection errors are retried up to 3 times, with exponential
  backoff. `Retry-After` is honored, up to 30 s.
- `413` splits a span or log batch in half and sends each half.
- Any other `4xx`, including `401`, drops the batch.
- A `partialSuccess` answer counts its rejected records as dropped.
- Profiles are not retried: a failed upload is skipped, and the next one carries new samples.

**Queues.** Up to 2,048 spans and 2,048 log records wait for export. Past that, new ones are
dropped and counted. Metrics are aggregated in process, so their memory does not grow with the
call rate.

## Download routes

The server serves the SDK itself. These routes are public: the SDK holds no secrets, and pip
sends no credentials.

| Route | Answer |
|---|---|
| `GET /sdk/python` | JSON: `{version, wheel, install, filename, sha256, size, requiresPython}`. `wheel` and `install` use the host the client used. |
| `GET /sdk/python/<filename>` | The wheel, `application/octet-stream`, with a strong `ETag` (`304` on `If-None-Match`) and `Cache-Control: public, max-age=300`. Another file name gets a JSON `404` naming the current wheel. |
| `GET /sdk/python/simple/` | PEP 503 project list: one link, `opsvorn-sdk`. |
| `GET /sdk/python/simple/opsvorn-sdk/` | PEP 503 file list: the wheel URL with `#sha256=` and `data-requires-python`. Project names are normalized, so `opsvorn_sdk/` works too. |

- The server builds the wheel from `sdks/python` at first use and keeps it in memory. It rebuilds
  when a file in `sdks/python` changes size or modification time.
- The wheel is byte-identical across rebuilds of the same source: the zip entries are sorted and
  carry fixed timestamps.
- `OPSVORN_SDK_PYTHON_DIR` points the server at another copy of `sdks/python`. The Docker image
  includes it.
- If the source is missing, every route answers `404 {"error": "The Python SDK is not available
  on this server"}`, and the server logs one warning.

## Authentication

- The SDK sends the ingest key as `Authorization: Bearer <key>`.
- Without `OPSVORN_INGEST_KEY`, the headers in `OTEL_EXPORTER_OTLP_HEADERS` are sent as they are, so
  `authorization=Bearer <key>` or `x-opsvorn-key=<key>` there works too. `OPSVORN_INGEST_KEY` wins over
  an `authorization` header.
- A wrong key gets `401`, which is not retried. `opsvorn-run --check` prints it, and with
  `OPSVORN_DEBUG=true` every dropped batch is logged.

## How fields are mapped

### Resource

The SDK sends the same resource on every request:

| Resource attribute | Source | Spans | Logs | Metrics |
|---|---|---|---|---|
| `service.name` | `OPSVORN_SERVICE`, `OTEL_SERVICE_NAME`, `DD_SERVICE`, else inferred from the command (`gunicorn app:app` → `app`) | `service` | `service` | `service` tag |
| `deployment.environment.name` | `OPSVORN_ENV`, `DD_ENV` | `env` | `env` | `env` tag |
| `service.version` | `OPSVORN_VERSION`, `DD_VERSION` | `version` | `version` tag | `version` tag |
| `host.name` | `OPSVORN_HOSTNAME`, `DD_HOSTNAME`, else the machine's host name | `host` | `host` | `host` |
| `OPSVORN_TAGS`, `DD_TAGS`, `OTEL_RESOURCE_ATTRIBUTES` | `key:value` pairs | `resourceAttributes` | tags | tags |
| `vcs.repository.url.full`, `vcs.ref.head.revision` | `OPSVORN_GIT_*`, `DD_GIT_*`, or the app's `.git` directory | `resourceAttributes` | tags | tags |
| `telemetry.sdk.name` = `opsvorn`, `telemetry.sdk.language` = `python`, `telemetry.sdk.version` | The SDK | `resourceAttributes` | tags | tags |
| `process.runtime.name` (`cpython`), `process.runtime.version` | The interpreter | `resourceAttributes` | tags | tags |

The Opsvorn intake treats leftover resource attributes as OpenTelemetry does: they stay on spans as
`resourceAttributes` and become tags on logs and metrics.

### Spans

| OTLP field | Opsvorn span field |
|---|---|
| `traceId`, `spanId`, `parentSpanId` | Same, as hex. Trace ids are 128-bit. |
| `name` | `name`. The server derives `resource` from the attributes (below). |
| `kind` (1 internal, 2 server, 3 client, 4 producer, 5 consumer) | `kind` |
| `startTimeUnixNano`, `endTimeUnixNano` | `startUs`, `durationUs` |
| `status.code` 2 with `status.message` | `status` `error` and `statusMessage`. The SDK never sets status OK itself; your code can. |
| `attributes` | `attributes`, plus `otel.scope.name` = `opsvorn_sdk` |
| `events` (`exception` events) | `events`, which error tracking reads |
| `links` | `links` |
| `traceState` | Not stored. It carries the sampling threshold (`ot=th:`) to downstream services. |

Span names and attributes by integration:

| Integration | Span name | Attributes |
|---|---|---|
| Flask, Django, FastAPI, Starlette, WSGI and ASGI servers (kind server) | `GET /orders/<int:pk>/`: the method and the framework's route template. Without a route: the method. | `http.request.method`, `http.route`, `url.path`, `url.scheme`, `url.query` (parameter names only: `a=?&b=?`), `http.response.status_code`, `server.address`, `server.port`, `client.address` (`X-Forwarded-For`, `X-Real-IP` or `Forwarded`, else the peer), `network.peer.address`, `network.peer.port`, `user_agent.original`, `network.protocol.version`, `component`. Code origin: `code.function`, `code.namespace`, `code.file.path`, `code.line.number`, `opsvorn.code.path` (the file relative to the app root). |
| requests, httpx, urllib3, http.client (kind client) | The method, as in `GET` | `http.request.method`, `url.full` (without credentials, query or fragment), `server.address`, `server.port`, `http.response.status_code`, `component` |
| psycopg, psycopg2, sqlite3 (kind client) | `SELECT users`: the operation and the table, or the system name | `db.system`, `db.name`, `db.statement`, `db.operation`, `server.address`, `server.port`, `network.transport` (`unix` for sockets), `component` |
| redis (kind client) | The command, as in `GET`, or `PIPELINE` | `db.system` = `redis`, `db.statement` (the command and key, values replaced with `?`), `db.operation`, `server.address`, `server.port`, `component` |
| `tracer.trace(name, resource=, span_type=)` and `@tracer.wrap()` | `name`, or the function's qualified name | `resource.name` and `span.type`, kept as attributes |
| Uncaught exceptions outside a request (`sys.excepthook`, threads, asyncio) | `uncaught_exception` | `opsvorn.error.origin`: `sys.excepthook`, `threading.excepthook`, `asyncio` or `asgi` |

- **Errors.** Server spans with a `5xx` status are errors; `4xx` is not. Client spans with a `4xx`
  or `5xx` answer are errors. An exception that escapes a span sets it to error.
- **Routes.** Django `re_path()` routes are sent as templates too: `^users/(?P<pk>[0-9]+)\.(?P<fmt>json|xml)/$`
  becomes `/users/<pk>.<fmt>/`. Unnamed groups, character classes and `\d`-style escapes become
  `<var>`, and anchors, flags and quantifiers are dropped, so the route never carries regex syntax.
- **Resource names.** Opsvorn derives each span's resource from its attributes: `GET /orders/<int:pk>/`
  from the method and route, `SELECT users` from the statement, `GET api.stripe.com/v1/charges`
  for client calls. A `resource.name` attribute does not override this.
- **Statements.** The SDK sends `db.statement` as the driver received it. Opsvorn replaces literals
  with `?` before anything is stored (see [Statement obfuscation](../telemetry/apm.md#statement-obfuscation)).
- **Sampling.** A sampled span carries `opsvorn.sample_rate`, the probability it was kept with.
  Errors are always kept. The server weights sampled spans by `round(1 / rate)`, so request
  counts and error rates stay close to the real ones.
- **Limits.** Spans keep up to 128 attributes, 128 events and 32 links; string values are cut at
  64 KB. The number of dropped attributes is sent as `droppedAttributesCount`.

### Errors

The SDK records an exception as an `exception` event on the span it escaped, and sets the span's
status to error with the exception message:

| Event attribute | Content |
|---|---|
| `exception.type` | Qualified class name, as in `psycopg.errors.UniqueViolation`. Builtins have no module prefix: `KeyError`. |
| `exception.message` | `str(exc)`, up to 4,096 characters |
| `exception.stacktrace` | The traceback as Python prints it, chained exceptions included, up to 30,000 characters |
| `exception.escaped` | `true` when the exception left the span |
| `opsvorn.exception.frames` | Structured frames as JSON (below), up to 24 KB |

Opsvorn groups these spans into issues by service, type and the top in-app frames (see
[Error tracking](../telemetry/apm.md#error-tracking)). The issue page renders
`opsvorn.exception.frames` as a structured stack trace:

```json
[
  {"function": "connect", "module": "socket", "file": "/usr/lib/python3.12/socket.py",
   "line": 845, "in_app": false, "context_line": "    sock.connect(sa)"},
  {"function": "", "file": "", "line": 0, "in_app": false,
   "chained": "cause", "exception": "ConnectionError: timed out"},
  {"function": "create_order", "module": "shop.orders", "file": "/srv/app/shop/orders.py",
   "path": "shop/orders.py", "line": 42, "in_app": true,
   "pre_context": ["    total = cart.total()", ""], "context_line": "    charge(card, total)",
   "post_context": ["    return order"],
   "locals": {"total": "Decimal('42.00')", "card": "<Card 4242>", "password": "[redacted]"}}
]
```

- **Order.** Frames run outermost first, like a Python traceback, and the last frame is where
  the exception was raised.
  - A chain is written oldest exception first. Each earlier exception's frames end with a
    marker frame: `chained` is `cause` for `raise ... from` or `context` for an exception raised
    while handling another, and `exception` names it.
  - A marker frame with `"omitted": n` stands for frames left out of a very deep stack.
  - Marker frames have an empty `function` and `file` and `line` 0, so readers that don't know
    them still parse the array.
- **In-app frames.** A frame is in-app unless its file is in the standard library,
  `site-packages`, `dist-packages`, the environment's scripts directory (console scripts such as
  `bin/gunicorn`) or the SDK, or is a synthetic `<...>` file.
- **Paths.** `path` is the file relative to the repository root. The root is `OPSVORN_APP_ROOT` if
  set, else the git checkout the app runs from. A deploy without `.git` but with a configured
  repository URL uses the working directory.
- **Source context.** Each frame carries its line plus 2 lines before and after, each cut at 500
  characters.
- **Local variables.** In-app frames carry up to 30 locals as `repr()` strings of up to 200
  characters, nested up to 3 levels and 10 items.
  - Values whose names contain `pass`, `secret`, `token`, `key`, `auth`, `cookie`, `session`,
    `credit`, `card`, `ssn` or `cvv` are replaced with `[redacted]`. `OPSVORN_REDACT` replaces
    this pattern with your own regular expression.
  - So are `name=value` pairs inside strings (query strings, cookies, DSNs) whose name matches,
    and `user:password@` in URLs.
  - `OPSVORN_EXCEPTION_LOCALS=false` turns locals off.
- **Size.** A stack deeper than 64 frames keeps its 10 outermost and 50 innermost frames, with an
  `omitted` marker between them. If the JSON is still over 24 KB, locals and source context are
  trimmed step by step until it fits.
- **Repository links.** With `vcs.repository.url.full` and `vcs.ref.head.revision` on the
  resource, each in-app frame links to its file and line at the deployed commit. Hosts: GitHub,
  GitLab, Bitbucket, Gitea and Azure DevOps.
  - The Datadog `git.repository_url` and `git.commit.sha` tags work too.
  - Frames without `path` under common container directories (`/app`, `/code`, `/usr/src/app`,
    `/srv/app`, `/opt/app`, `/workspace`, `/var/task` and `/home/site/wwwroot`) are matched to the
    repository root.

The same frames are shown for any SDK that sends `opsvorn.exception.frames` in this format. Errors
without it show the plain `exception.stacktrace`.

### Logs

The SDK captures records from the standard `logging` module, at `INFO` and above by default
(`OPSVORN_LOGS_LEVEL`). Libraries that log through `logging` (structlog's stdlib integration,
loguru with a `logging` sink) are captured too.

| OTLP field or attribute | Content | Opsvorn log field |
|---|---|---|
| `timeUnixNano` | `record.created` | `timestamp` |
| `severityNumber` | `DEBUG` 5, `INFO` 9, `WARNING` 13, `ERROR` 17, `CRITICAL` 21 (custom levels by range) | `status`: `debug`, `info`, `warn`, `error`, `critical` |
| `severityText` | `record.levelname` | Used only without a severity number |
| `body` | The formatted message, up to 64 KB | `message` |
| `traceId`, `spanId`, `flags` | The active span when the record was written | `traceId`, `spanId` |
| `logger.name` | The logger | `attributes` |
| `code.function`, `code.file.path`, `code.line.number`, `thread.name` | Where the record was written | `attributes` |
| `exception.type`, `exception.message`, `exception.stacktrace` | `exc_info` (`log.exception()`) | `attributes` |
| `code.stacktrace` | `stack_info=True` | `attributes` |
| `extra={...}` keys | Up to 64 per record, values up to 1,024 characters. Numbers and booleans keep their type. | `attributes` |

- `otel.scope.name` = `opsvorn_sdk.logging` is added to the attributes. `source` is empty.
- **Error logs after the span ended.** A record with `exc_info` for an exception that already
  ended a span is linked to that span, even though it is no longer active. This covers servers
  that log the error after closing the request, such as uvicorn's `Exception in ASGI application`.
- **Log injection.** The SDK also adds `trace_id`, `span_id`, `service`, `env` and `version` (and
  ddtrace's `dd.*` names) to every record, so a log format or JSON formatter can print them. See
  the README's [Logs](../../sdks/python/README.md#logs) section.
- The SDK's own records (`opsvorn_sdk.*`) and records written while it exports are never captured.

### Metrics

| SDK call | OTLP | Opsvorn |
|---|---|---|
| `metrics.increment()`, `decrement()`, `count()` | Delta monotonic sum, one point per series per interval | `count`. `decrement()` sends a negative delta, as in DogStatsD. |
| `metrics.gauge()` | Gauge, the last value of the interval | `gauge` |
| `metrics.histogram()`, `distribution()`, `timed()`, `timing()` | Delta exponential histogram (count, sum, min, max and buckets) | `distribution` with percentiles |

- Tags (`["plan:pro", "canary"]` or a dict) become point attributes, then Opsvorn tags. A tag
  without a value becomes an empty string.
- Every metric also gets the resource tags: `service`, `env`, `version`, `host` and the rest.
- `timed()` records milliseconds. DogStatsD records seconds unless `use_ms=True`; pass
  `use_ms=False` to keep seconds.
- Limits: 2,000 series per process (new series past that are dropped and counted), 32 tags per
  point, names up to 200 characters, tag values up to 200 characters.

### Runtime metrics

On by default (`OPSVORN_RUNTIME_METRICS=false` turns them off), every 10 s. Every point carries
`process.pid`, so the workers of a pre-fork server stay separate series. The names follow
Datadog's `runtime.python.*` metrics where they exist.

| Metric | OTLP type | Unit | Meaning |
|---|---|---|---|
| `runtime.python.cpu.time.user`, `cpu.time.sys` | Gauge | s | CPU time used during the interval |
| `runtime.python.cpu.percent` | Gauge | % | CPU use during the interval (100 = one core) |
| `runtime.python.cpu.ctx_switch.voluntary`, `.involuntary` | Gauge | {switch} | Context switches during the interval |
| `runtime.python.mem.rss` | Gauge | By | Resident memory |
| `runtime.python.thread_count` | Gauge | {thread} | Live threads |
| `runtime.python.open_file_descriptors` | Gauge | {file_descriptor} | Open file descriptors (Linux and macOS) |
| `runtime.python.gc.count.gen0`, `gen1`, `gen2` | Gauge | {object} | Objects tracked per generation |
| `runtime.python.gc.collections.gen0`, `gen1`, `gen2` | Delta monotonic sum | {collection} | Collections during the interval |
| `runtime.python.gc.pause.time`, `gc.pause.max` | Gauge | ms | Total and longest collector pause during the interval |
| `runtime.python.gc.pause.duration` | Delta exponential histogram | ms | Distribution of collector pauses |

The service page's **Runtime** tab charts them.

**Self-metrics.** The SDK reports its own health as delta sums, only when non-zero:
`opsvorn.sdk.spans.exported`, `opsvorn.sdk.spans.dropped`, `opsvorn.sdk.logs.exported`,
`opsvorn.sdk.logs.dropped` and `opsvorn.sdk.export.errors`.

### Profiles

With `OPSVORN_PROFILING=true`, a thread samples every application thread's stack about 100 times a
second. Every 60 s it uploads a gzipped pprof profile to `POST /ingest`, the Pyroscope-compatible
endpoint of the [continuous profiler](../telemetry/profiling.md). Profiles show up under
**Profiler**, and in the **Code hotspots** tab of a span in the trace view.

- **Sample types:** `samples` (`count`) and `wall` (`nanoseconds` of wall-clock time). The period
  is 10,000,000 `wall` `nanoseconds` (100 Hz).
- **Labels per sample:**
  - `thread id`, `thread name`;
  - `span id` and `local root span id`, while a span is active on the thread;
  - `trace endpoint`: the local root span's name, as in `GET /orders/<int:pk>/`.

  These are the labels Datadog's profilers use, for code hotspots and per-endpoint profiles.
- **Query:**
  - `name` is `<service>.wall{service_name=..,env=..,version=..,host=..}`, Pyroscope's application
    name and labels. Opsvorn reads these four labels as the profile's service, environment, version
    and host.
  - `spyName` is `pyspy`, which Pyroscope servers, Opsvorn included, read as the Python runtime. The
    `User-Agent` header still names the SDK.
  - `from` and `until` are epoch seconds.

## What is dropped

- **Query strings.** Values are never recorded: `url.query` keeps parameter names only, and
  `url.full` on client spans has no query.
- **Request and response bodies, and headers** other than the user agent and forwarding headers,
  are not recorded.
- **Statement values.** SQL statements are sent as the driver received them, and Opsvorn replaces
  their literals with `?`. Redis values never leave the process.
- **Secrets in locals** are replaced with `[redacted]` in the process. The full values never leave
  it.
- **Excess data** is cut at the limits above and counted: attributes past 128 per span, extras
  past 64 per log record, metric series past 2,000.
- **Sampled-out traces** are not sent, unless they contain an error.

## Limits

| Limit | Value |
|---|---|
| Spans queued for export | 2,048 per process (`max_queue_spans`) |
| Log records queued | 2,048 per process (`max_queue_logs`) |
| Batch size | 512 records (`batch_size`) |
| Export timeout | 10 s per request (`init(export_timeout=...)`) |
| Attributes, events, links per span | 128, 128, 32 |
| String attribute value | 64 KB |
| Log message | 64 KB |
| Log extras | 64 per record, 1,024 characters each |
| Exception message, stack trace | 4,096 and 30,000 characters |
| Structured frames | 64 frames, 30 locals per frame, 24 KB of JSON |
| Metric series | 2,000 per process |
| Request body | The intake's limits apply: 16 MB as sent, 64 MB decompressed. A batch of 512 spans is far below them. |

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `opsvorn-run --check` prints `FAILED (HTTP 401 ...)` | The ingest key is wrong or revoked (`Invalid or revoked ingest key`) or missing (`Missing API key`). Create one in **Data sources → Ingest keys**. |
| `--check` prints `FAILED (ConnectionRefusedError: ...)`, `FAILED (gaierror: ...)` or a timeout | `OPSVORN_ENDPOINT` is wrong or unreachable from that machine. It is the server's base URL, without `/v1/...`. |
| No `[opsvorn] opsvorn-sdk ...` line when the app starts | The SDK did not load: the command was not started through `opsvorn-run`, or a launcher cleared `PYTHONPATH`. Use `import opsvorn_sdk.auto` instead. |
| `pip install` says `No matching distribution found for opsvorn-sdk` | Over plain `http://`, add `--trusted-host <host>`. With Python older than 3.9, pip skips the wheel (`Requires-Python >=3.9`). |
| Spans are named `GET` or `GET /users/123` | The framework is not one of the supported ones. Call `opsvorn_sdk.set_route("/users/{id}")` in the handler. |
| Logs are not linked to traces | The log was written outside a request span, after it ended (Werkzeug's request log), or in a thread pool that does not carry context (`multiprocessing.pool.ThreadPool`). |
| Stack frames have no repository links | No `.git` directory and no `OPSVORN_GIT_REPOSITORY_URL`/`OPSVORN_GIT_COMMIT_SHA`, or the repository host is not supported. |
| No runtime metrics under uWSGI | uWSGI disables threads by default. Start it with `--enable-threads`, and with `--lazy-apps` when it pre-forks. |
| Anything else | Run with `opsvorn-run --debug` (or `OPSVORN_DEBUG=true`) to log integrations, sampling decisions, exports and retries. `opsvorn-run --info` prints the resolved configuration and each integration's status. |

## Measured overhead and throughput

**App overhead** (`sdks/python/bench/bench.py`). A Flask app served by gunicorn (one gthread
worker, four threads); each request runs one SQLite query and logs one line. Four keep-alive
client processes drive it, and every mode exports to a local stub. Median of 3 rounds, 10 s per
mode. Python 3.13.11, ddtrace 4.17.3, macOS on 8 Apple silicon cores, under heavy load from other
work (load average 40 to 56):

| Mode | Requests/s | Worker CPU per request (µs) | p50 (ms) | p99 (ms) | Worker RSS (MB) |
|---|---|---|---|---|---|
| Uninstrumented | 365 | 2863 | 10.49 | 21.66 | 33.4 |
| Opsvorn SDK (traces, logs, runtime metrics) | 266 | 3431 | 12.68 | 41.12 | 45.2 |
| Opsvorn SDK, traces only | 310 | 3437 | 12.20 | 34.61 | 44.1 |
| Opsvorn SDK + profiler | 261 | 3576 | 13.59 | 42.44 | 47.0 |
| ddtrace | 187 | 4808 | 19.65 | 56.81 | 56.9 |
| ddtrace + profiler | 170 | 5511 | 20.47 | 63.18 | 63.8 |

Worker CPU per request is the steadiest column. In every round each Opsvorn mode used less CPU per
request than ddtrace: 3095 to 3716 µs, against 4690 to 4895 µs.

**Per-call cost** (`sdks/python/bench/micro.py`, 20,000 calls each, Python 3.13.11). "App
thread" is the CPU spent in the calling thread. "Process" adds the exporter thread's share.

| Operation | App thread CPU per call (µs) | Process CPU per call (µs) |
|---|---|---|
| `log.info()` without the SDK, for comparison | 8.7 | 8.7 |
| Span: start, 4 attributes, end | 14.4 | 44.4 |
| `log.info()` captured inside a span | 31.6 | 50.7 |
| `metrics.increment()` | 3.9 | 3.9 |
| `metrics.histogram()` | 5.0 | 5.0 |

One core exports about 33,000 spans per second. On Python 3.9.6 every operation took about twice
as long, including the uninstrumented `log.info()`.

**Intake throughput** (`sdks/python/bench/intake.py`). One process sent 20,000 spans to an Opsvorn
development server (`apps/server/scripts/dev-sdk-python.ts`, data in memory) on the same loaded
machine (load average about 40): 10 rounds of 500 traces of four spans, each round flushed until
Opsvorn had answered. The exporter sent 50 gzipped OTLP/JSON requests of about 400 spans each over
one keep-alive connection.

| Spans sent | Accepted | Lost | Time spent flushing | Accepted per second | End to end per second |
|---|---|---|---|---|---|
| 20,000 | 20,000 | 0 | 10.28 s | 1,945 | 1,878 |

The service's request count for `GET /bench/{id}` matched the traces sent. Each process exports
over its own connection, so gunicorn and uvicorn workers send in parallel.

## Compatibility testing

**Test suite.** `sdks/python/tests` (149 tests) passes on CPython 3.9.6 and 3.13.11. The
Flask, Django, FastAPI and Starlette tests run real apps when those frameworks are installed and
are skipped otherwise. `apps/server/test/sdk-python.test.ts` replays recorded SDK output through
Opsvorn's intake and checks the stored spans, issues, logs and metrics.

**Real apps.** Three apps started through `opsvorn-run` sent to an Opsvorn development server, with
PostgreSQL 14 and Redis 8.6, on Python 3.13.11. Versions: Flask 3.1.3, Django 6.1.4, FastAPI
0.168.0 with Starlette 1.10.0, gunicorn 27.0.1, uvicorn 0.56.0, requests 2.34.2, httpx 0.29.0,
psycopg 3.3.10, psycopg2 2.9.13 and redis-py 8.2.0.

| App | Server | Exercised |
|---|---|---|
| Flask | Werkzeug development server | Route templates; Redis commands and pipelines; psycopg 3, psycopg2 and sqlite3 queries; `requests` and `httpx` calls to the FastAPI app; an error with secrets in its locals |
| FastAPI | uvicorn | Path parameters, an `APIRouter` prefix and a mounted Starlette app; async Redis and async psycopg 3; an `httpx.AsyncClient` call back into the app; an error |
| Django | `runserver`, gunicorn with 2 workers, and uvicorn (ASGI) | `path()` and `re_path()` routes, a sync and an async view, SQLite queries through `connection.cursor()`, an error |

What Opsvorn showed:

- **One trace across services.** A Flask request that called the FastAPI app three times, twice
  through `requests` and once through `httpx`, is one trace of 12 spans over both services. The
  FastAPI app's own `httpx.AsyncClient` call is in it too, and no span is missing its parent.
- **Routes.** Server spans are named by the route template on every server:
  `GET /items/{item_id}`, `GET /v2/things/{thing}`, `GET /orders/<int:pk>/`,
  `GET /async/<slug:slug>/`, and `GET /legacy/<code>/` for the `re_path()` route.
- **Errors.** Each failing route became one issue whose culprit is the app's own function, such
  as `fail in sdk-python/interop/django_app.py`. That function's frame is the only in-app frame;
  gunicorn, uvicorn, their console scripts and the framework middleware are library frames. Its
  locals were captured, with the `secret` and `api_key` keys shown as `[redacted]`.
- **Logs.** Records written during a request carry its trace and span ids, including uvicorn's
  access log, Django's `Internal Server Error` and uvicorn's `Exception in ASGI application`,
  which uvicorn writes after the request span has ended. Server lifecycle logs have none, and
  neither do the request lines that Werkzeug and `runserver` write after the response is sent.
- **Runtime metrics.** Each process sent the 17 runtime metrics.
- **Launcher.** Run by its full path, with the virtualenv neither activated nor on `PATH`,
  `opsvorn-run` found `python`, `gunicorn` and `uvicorn` in the virtualenv.
- **Not on the server yet.** Remote sampling (`GET /sampling`) is built by another team. Until
  it exists, the SDK keeps its local sample rate, and says so only with `OPSVORN_DEBUG`.

## Known limitations

- **OpenTelemetry API.** There is no bridge: spans created through `opentelemetry.trace` are not
  part of Opsvorn's traces.
- **Task queues.** Celery, RQ and Dramatiq tasks are not instrumented. Use `opsvorn_sdk.inject` and
  `opsvorn_sdk.extract` to carry the trace across the queue.
- **Thread pools.** `multiprocessing.pool.ThreadPool` tasks do not inherit the active span; use
  `concurrent.futures.ThreadPoolExecutor`.
- **Profiler.** Before Python 3.12, samples on asyncio event-loop threads are not attributed to
  spans.
- **Not tested yet:** uWSGI, free-threaded builds (3.13t) and Python 3.14.
- **Header propagation.** `http.client` always sends `traceparent`, even when `tracecontext` is not
  among the configured propagation styles.
- **`dd.trace_id` in logs** is 32 hex characters (ddtrace's format for 128-bit ids). A log pipeline
  that expects the older 64-bit decimal form needs its parsing rule updated.
- **Deployment events.** The SDK does not send deployment markers. Use the Events API.
