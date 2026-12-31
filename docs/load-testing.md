# Load testing

Load testing answers "how does this service behave under real traffic, and did the last deploy make
it worse?". You describe a **test**: one or more **scenarios** that run in parallel, each with an
**executor** that decides how much load to apply (k6's six executors, same names and semantics)
and a **flow** of HTTP, WebSocket and browser steps that virtual users (VUs) loop through. You can
also bring a **k6 script** unchanged. **Thresholds** turn a run into a pass or fail verdict that CI
gates, schedules notify on and pages are sent for. Every run keeps a per-second series, a k6-style
summary, mergeable latency histograms, and logs. Runs are compared to a **baseline**, tied to the
service's **APM traces**, and can search for the **breaking point** on their own. Load only goes to
hosts on an **allowlist** an admin verified, within owner-set **limits**.

| Piece | Where |
| --- | --- |
| Test model, executors, thresholds, templates, breakpoint plan, comparison rules (shared with the web UI as `@shared/loadtest`) | `apps/server/src/shared/loadtest.ts` |
| The load engine: executors, VU scheduling, flows, checks, extraction, data, auto-abort | `apps/server/src/loadtest/engine.ts` |
| HTTP client with per-phase timings, cookies, `{{templates}}` | `loadtest/http.ts`, `loadtest/cookies.ts`, `loadtest/template.ts` |
| WebSocket and browser steps | `loadtest/ws.ts`, `loadtest/browser.ts` |
| k6 scripts: reading options (`k6.ts`), worker-thread VUs (`k6-host.ts`, `k6-worker.mjs`) | `loadtest/k6*.ts`, `loadtest/k6-worker.mjs` |
| Per-second aggregation, HDR-style mergeable histograms, summaries, threshold evaluation | `loadtest/stats.ts`, `loadtest/histogram.ts` |
| Run lifecycle: queueing, distribution across locations, live state, finishing, breakpoint judging, comparison | `loadtest/runs.ts` |
| Task handler (runs in the server and on private-location runners) | `loadtest/handler.ts` |
| Schedules (leader), startup recovery | `loadtest/runtime.ts` |
| Change events, telemetry metrics, notifications, paging | `loadtest/effects.ts` |
| Allowlist and its DNS and file proofs | `loadtest/allowlist.ts` |
| Owner limits | `loadtest/settings.ts` |
| Importers (curl, HAR, OpenAPI, Postman, k6, monitors, Opsvorn export) | `loadtest/importers.ts` |
| JUnit XML and JSON summary | `loadtest/reports.ts` |
| CSV data files | `loadtest/data.ts` |
| Row ↔ API shapes | `loadtest/model.ts` |
| HTTP API (`/api/v1/load-tests/*`) | `apps/server/src/api/loadtests.ts` |
| Tables | `apps/server/src/db/schema.ts` (see [Data model](#data-model)) |
| Web UI (`/load-tests/*`) | `apps/web/src/pages/load-tests/` |
| Tests | `apps/server/test/loadtest-{engine,api,import,k6}.test.ts` |
| Demo story and dev server | `apps/server/scripts/demo-loadtest.ts`, `scripts/dev-loadtest.ts` |

## Concepts

### Tests, scenarios and flows

A **test** has a name, a description, tags, an optional **service** (for paging and the service
page) and **APM service** name (for trace correlation), a **base URL**, **variables**,
**secrets**, **data files**, **options**, **thresholds**, a **schedule** and **notification**
settings. Its load is one or more **scenarios** (up to 20) that start together, unless a scenario
sets `startTime`. Each scenario has an **executor**, a **flow** of up to 200 steps, and optionally a
**data file** binding and browser VUs.

A test is either a **flow** test, built in the editor or imported, or a **script** test: a k6
script (see [k6 scripts](#k6-scripts)).

A **run** is one execution of a test. It copies the test's config with the run's overrides
applied, so editing the test later never rewrites history. Runs are numbered per test (#1, #2…).

| Run status | Meaning |
| --- | --- |
| `queued` | Waiting for its location to start it: the built-in location runs one load test at a time, and a private location waits for a runner with a free task slot |
| `running` | Applying load |
| `completed` | Every executor finished |
| `stopped` | Someone pressed Stop (or called `POST /load-tests/runs/:runId/stop`) |
| `aborted` | Opsvorn stopped it early: an `abortOnFail` threshold failed, the error-rate guard tripped, a request went to a host that isn't on the allowlist, or a script called `exec.test.abort()` |
| `error` | It could not run or lost a location: invalid config, a runner that went quiet, Opsvorn restarting during the run |

The **result** is the verdict: `passed` when the run completed and every threshold held,
`failed` when a threshold failed or the run aborted or errored, and `null` while running, for a
stopped run whose thresholds held, and for breakpoint searches that ran (they measure; they don't
judge). The API's `ok` is `result === 'passed'` (or `null` with no verdict).

### Executors

Durations are in seconds in the API (the UI and k6 scripts accept `"30s"`, `"5m"`, `"1h30m"`).

| Executor | Model | Fields | What it does |
| --- | --- | --- | --- |
| `constant-vus` | closed | `vus`, `duration` | A fixed number of VUs loop over the flow |
| `ramping-vus` | closed | `startVUs`, `stages[{duration, target}]`, `gracefulRampDown` | VUs ramp linearly between stage targets |
| `constant-arrival-rate` | open | `rate`, `timeUnit`, `duration`, `preAllocatedVUs`, `maxVUs` | Starts `rate` iterations per `timeUnit` whatever the response times |
| `ramping-arrival-rate` | open | `startRate`, `timeUnit`, `stages`, `preAllocatedVUs`, `maxVUs` | The start rate ramps linearly between stage targets |
| `per-vu-iterations` | iterations | `vus`, `iterations`, `maxDuration` | Each VU runs the flow `iterations` times |
| `shared-iterations` | iterations | `vus`, `iterations`, `maxDuration` | The VUs share `iterations` in total |

Every executor also takes `gracefulStop` (default 30 s: how long in-flight iterations get to
finish when the executor ends) and `startTime`. `timeUnit` defaults to 1 s, `maxDuration` to
600 s.

Closed-model executors (VUs) slow down when the system slows down, which hides latency: a VU
waiting on a slow response sends nothing else. Open-model executors (arrival rate) keep starting
iterations on schedule, which is how real traffic behaves. When an arrival-rate executor has no
free VU, it grows up to `maxVUs` and then counts a **dropped iteration** (`dropped_iterations`),
as k6 does: a sign that the target can't keep up, or that `maxVUs` is too low.

### Steps

| Step | Fields | Notes |
| --- | --- | --- |
| `http` | `method`, `url` (a path resolved against the base URL, or absolute), `query`, `headers`, `bodyType` (`none`, `json`, `form`, `raw`) with `body` (json, raw) or `form` (key-value pairs), `checks`, `extract`, `think`, `timeoutMs`, `followRedirects`, `expectedStatus` | `expectedStatus` decides what counts toward `http_req_failed` (default `"200-399"`; lists and ranges such as `"200,201,404"`) |
| `group` | `name`, `steps` | A named section with its own duration stats (`group_duration`) |
| `sleep` | `think: {min, max}` (seconds; `max` optional) | Pauses the VU for a random time in the range |
| `ws` | `url` (`ws://`, `wss://` or a path), `headers`, `messages` (sent in order), `expect` (a substring replies must contain), `expectCount` (default one reply per message), `holdMs`, `timeoutMs` | `ws_connecting`, `ws_session_duration`, `ws_sessions_failed`, messages sent and received |
| `browser` | `url`, `waitFor` (a CSS selector), `timeoutMs` | A real Chromium page load per iteration, in scenarios with browser VUs (1–5): LCP, FCP, TTFB, CLS and load time as `browser_web_vital_*` |

**Checks** are assertions that count toward the `checks` rate without failing the request:
`{source, property, operator, target}` where `source` is `status`, `header`, `body`, `json` (a
JSONPath such as `$.items[0].id`) or `latency`, and `operator` is `eq`, `neq`, `lt`, `lte`, `gt`,
`gte`, `contains`, `not_contains`, `matches`, `exists` or `not_exists`.

**Extraction** stores a value from a response for later steps of the same iteration:
`{name, source, path}` with `source` `json` (JSONPath), `regex` (first capture group), `header`,
`cookie` or `status`. Later steps use it as `{{name}}`.

**Think time** (`think: {min, max}` seconds) pauses after a step. Every iteration starts with an
empty cookie jar, which keeps the cookies its responses set for its later requests.

### Templates and variables

Any URL, header, query value or body can use `{{…}}`. Names are looked up in this order:
extracted values, the current data row, test variables, `secrets.NAME`, and the built-ins `__VU`,
`__ITER`, `__SCENARIO` and `__LOCATION`. Functions (the `$` is optional):

| Template | Value |
| --- | --- |
| `{{$uuid}}` | A random UUID |
| `{{$randomInt(1,100)}}` | An integer in the range |
| `{{$randomString(8)}}` | Letters and digits |
| `{{$randomItem(a,b,c)}}` | One of the items |
| `{{$timestamp}}`, `{{$timestampMs}}`, `{{$isoTimestamp}}` | The current time |
| `{{$vu}}`, `{{$iter}}` | The VU number and its iteration |

**Secrets** are sealed with the server key when saved and never returned by the API (the API
shows only their names). They are unsealed for the run and redacted from run logs.

### Data files

A test can carry CSV files with a header row (1.5 MB in total, copied into the run so runners get
them too). A scenario binds one file with a `mode` and an `order`, and the columns of the
iteration's row become template variables (`{{email}}`):

| | `sequential` | `random` | `unique` |
| --- | --- | --- | --- |
| `shared` | All VUs walk one cursor through the rows, wrapping around | A random row | Each row is used once; the scenario stops when they run out |
| `per-vu` | Each VU walks the rows from the first | A random row | Each VU keeps one row for the whole run (one account per VU) |

In a distributed run, `unique` rows are dealt out across locations so they stay unique.

### Options

| Option | Default | |
| --- | --- | --- |
| `httpTimeoutMs` | 30 000 (60 000 for scripts) | Per request, unless the step sets `timeoutMs` |
| `maxRedirects` | 10 | Each hop is checked against the allowlist |
| `freshConnections` | off | New TCP/TLS connections every iteration instead of keep-alive per VU |
| `insecureTls` | off | Accept invalid certificates (staging) |
| `userAgent` | `Opsvorn-LoadTest/1.0` | |
| `maxErrorRate` | the owner's `defaultMaxErrorRate` (50%) | The error-rate guard: abort when more than this percentage of requests failed over the last 10 seconds. `null` or `0` turns it off |

### Thresholds

A threshold is `{metric, condition, abortOnFail?, delayAbortEval?}`, written as in k6:

```json
[
  { "metric": "http_req_duration", "condition": "p(95)<500" },
  { "metric": "http_req_duration{step:\"Place order\"}", "condition": "p(99)<1500" },
  { "metric": "http_req_failed", "condition": "rate<0.01", "abortOnFail": true, "delayAbortEval": 30 },
  { "metric": "checks", "condition": "rate>0.99" }
]
```

| Metric kind | Metrics | Aggregations |
| --- | --- | --- |
| Trend (ms, or unitless for CLS) | `http_req_duration`, `http_req_waiting`, `http_req_blocked`, `http_req_connecting`, `http_req_tls_handshaking`, `http_req_sending`, `http_req_receiving`, `iteration_duration`, `group_duration`, `ws_connecting`, `ws_session_duration`, `browser_web_vital_lcp`, `browser_web_vital_fcp`, `browser_web_vital_ttfb`, `browser_web_vital_cls` | `avg`, `min`, `med`, `max`, `p(N)`, `count` |
| Rate (0–1) | `http_req_failed`, `checks`, `ws_sessions_failed` | `rate`, `count` |
| Counter | `http_reqs`, `iterations`, `dropped_iterations`, `data_received`, `data_sent` | `count`, `rate` (per second) |
| Gauge | `vus_max` | `value`, `max`, `min` |

Operators are `<`, `<=`, `>`, `>=`, `==` (`===` is read as `==`) and `!=`. Values may carry a
unit, `ms`, `s` or `%`: `p(95)<1.5s`, `rate<1%`. Tag filters narrow a metric to a `step`, `group`, `scenario`,
`status`, `method`, `check` or `location`, for example `http_req_duration{scenario:"buyers",status:"200"}`.

Thresholds are evaluated live, every second, over everything recorded so far (merged across
locations). `abortOnFail` stops the run as soon as the threshold fails, after `delayAbortEval`
seconds. Final verdicts are computed again from the merged histograms when the run finishes.

### Test templates

The editor's templates are k6's test types, scaled to the VUs you pick:

| Template | Load | Thresholds |
| --- | --- | --- |
| Smoke | 2 VUs for 60 s | failed < 1%, p95 < 1 s |
| Average load | ramp to N VUs over 5 m, hold 30 m, down over 5 m | failed < 1%, p95 < 500 ms, checks > 99% |
| Stress | ramp to 2N over 10 m, hold 30 m, down over 5 m | failed < 5%, p95 < 1.5 s |
| Spike | 10N in 2 m, then down over 1 m | failed < 10% |
| Soak | ramp to N, hold 8 h, ramp down | failed < 1%, p95 < 500 ms |
| Breakpoint | arrival rate ramping from 1 to max(100, 20N) iterations/s over 30 m | failed < 5% and p95 < 2 s, both aborting the run after 10 s |

## Running a test

Start a run from the test page (**Run now**), from the API, from a schedule or from CI. The run
dialog lets you override, for this run only:

| Override | |
| --- | --- |
| `baseUrl` | Point the same test at staging or a review app |
| `variables` | Merged over the test's variables |
| `vus` | Scales the closed-model and iteration scenarios so their VUs add up to about this many (the open-model ones when there are none) |
| `rate` | Scales the open-model (arrival-rate) scenarios so their peak rates add up to this many iterations per second |
| `duration` | Seconds of load: the whole plan is stretched or squeezed to this length, keeping its shape |
| `locations` | Up to 10 locations to split the load across |
| `version`, `commit`, `note` | Recorded on the run, shown in trends and comparisons |

The dialog previews the plan as you type (peak VUs, peak request rate, length of the load). When
you start it, Opsvorn checks the run against the limits and the allowlist, refusing it with the
reason if it doesn't fit, then queues it.

The run page is one page that fills in as the run goes. The header has the status, the verdict,
the trigger, the version and the stat tiles (VUs, requests per second and p95 in the last second,
error rate, requests so far; after the run: requests, p95, error rate, checks, iterations, peak
VUs and data). Below them, **Live** (while running) or **Over time** charts: **Throughput**
(requests per second and VUs, with the planned load and, with APM correlation, what the service
saw), **Response time** (p50, p95 and p99, plus the service's own p95) and **Errors** (error rate
and failures per second, plus the service's error rate). Breakpoint runs shade each step of the
search on the charts. Then the
sections, each shown when it has something to show: **Thresholds** (live while running),
**Request timing** (blocked, connecting, TLS, sending, waiting, receiving), **Requests** per step
(sortable; click a row for its timings and status codes), **Status codes**, **Checks**, **Errors**
(grouped, with a sample request and response each), **Scenarios and groups**, **Locations**,
**WebSockets**, **Browser pages** (Web Vitals graded on p95), **Breaking point**, and the
**Run log** (the last 500 lines). The menu sets or clears the test's baseline, downloads JUnit
and `summary.json`, and deletes the run.

Stopping a run gives in-flight iterations their graceful stop. Instances refresh the heartbeat of
the runs they hold every 10 seconds; a run nobody heard from for 60 seconds is finished with
"Lost contact with the run". On startup, Opsvorn finishes the runs it was running before a restart
("Opsvorn restarted during the run").

## Safety

Load tests generate real traffic, so Opsvorn refuses to send any of it to a host nobody vouched for.

### The allowlist

Admins add hosts under **Load tests → Allowlist**: a hostname (its subdomains match too) or
`host:port`. Each entry is verified one of three ways:

| Method | Proof |
| --- | --- |
| `dns` | A TXT record `opsvorn-loadtest=<token>` on the host or on `_opsvorn-loadtest.<host>` |
| `file` | `https://<host>/.well-known/opsvorn-loadtest.txt` (or `http://`) contains the token |
| `manual` | An admin approves it explicitly (verified at once) |

Only verified entries count. The check runs when a run is queued (on the base URL, every absolute
URL in the flow, and every URL a script names literally) and again on **every request and every
redirect** inside the engine, so a template or a script that builds URLs at run time can't reach
another host: the request fails and the run aborts with `allowlist`.

### Limits

Owners set instance-wide limits under **Load tests → Settings**:

| Setting | Default | Ceiling |
| --- | --- | --- |
| `maxVus` | 500 (per run, all locations together) | 20 000 |
| `maxRps` | 2 000 (per run, split across its locations) | 100 000 |
| `maxDurationSec` | 3 600 | 24 h |
| `maxConcurrentRuns` | 2 (a run past this is refused with a 409, not queued) | 20 |
| `defaultMaxErrorRate` | 50% (the error-rate guard for tests that don't set one) | |
| `allowScriptsOnServer` | off: k6 scripts only run on private locations | |

A run whose plan needs more VUs, a higher request rate (when the plan fixes one) or a longer
duration than the limits is refused when you start it, with the number that doesn't fit. Flows
whose request rate depends on response times are held to `maxRps` while they run: requests wait
for their turn, and the log says "Requests are being throttled to N/s".

The built-in location runs one load test at a time. Other fixed limits: 20 scenarios, 200 steps
per scenario, 5 browser VUs per scenario, 200 VUs per location for k6 scripts, 1.5 MB of data
files, 10 locations per run.

## Importing

**New test → Import** turns existing traffic descriptions into a flow you can edit before saving:

| Source | What becomes a step |
| --- | --- |
| curl | One request per `curl` command (paste several; each starts on a line beginning with `curl`). Understands `-X`, `-H`, `-d`/`--data`/`--data-raw`/`--data-binary`, `--data-urlencode`, `--json`, `-u`, `-b`, `-A`, `-e`, `--url`, `-m`, `-G`, `-I`, `-L`, `-k`; `-F` fields are sent URL-encoded, with a warning |
| HAR | Every request in a browser recording, grouped by page, with the recorded pauses as think time (at most 60 s each). Static assets, and requests to sites other than the pages' own (analytics, ads, widgets; `api.shop.example.com` is the same site as `www.shop.example.com`), are dropped with a warning unless you keep them. Cookie headers are dropped with a warning: each VU has its own cookie jar, so log in as part of the flow |
| OpenAPI 3 (JSON or YAML) | The operations you pick. Path parameters become `{{variables}}` with example values, JSON bodies come from the spec's examples or are built from the schemas, the base URL comes from `servers[0]`, and bearer or API-key security becomes a header that reads a secret (`TOKEN`, `API_KEY`) |
| Postman v2.0 and v2.1 | Every request in the collection, folders as groups, collection variables as test variables (a base URL variable becomes the base URL), bearer, basic and API-key auth as headers, GraphQL bodies as JSON |
| k6 | A k6 script becomes a script test (see below) |
| An Opsvorn monitor | An HTTP monitor's request, or an API monitor's steps, as a smoke test |
| Opsvorn export | A test exported with `GET /load-tests/:id/export`, with its config, schedule and notification settings. Secret values are never exported, so you fill them in again; notification channels and the linked service belong to the other instance, so you pick them again. The schedule and paging come in switched off until you turn them back on |

In the UI every import opens in the editor as a draft with its warnings, and nothing is saved until
you save it. `POST /load-tests/import` saves an exported test directly.

## k6 scripts

A script test runs a k6 script as is. Opsvorn reads `export const options` when you save
(scenarios, executors, thresholds, `vus`/`duration`/`iterations`/`stages` shortcuts,
`insecureSkipTLSVerify`, `userAgent`, `noConnectionReuse`, `noVUConnectionReuse`, `maxRedirects`,
`discardResponseBodies`, `setupTimeout`, `teardownTimeout`, `noSetup`, `noTeardown`,
`noCookiesReset`, `throw`), shows what it found and every problem with its line number, and plans
the run from it like any other test. `__ENV` holds the test's
variables plus `BASE_URL` (the base URL), so `http.get(__ENV.BASE_URL + '/')` works with run
overrides.

Each VU is a worker thread with its own JavaScript context. `setup()` runs once per location
before the VUs start and `teardown()` after them, with the data `setup()` returned. Requests are
named by `tags.name`, by `http.url\`…\`` templates, or by URL (at most 100 names per scenario,
then "(other URLs)"), and get the same stats, checks, thresholds, APM correlation and allowlist
enforcement as flow steps. `console.log` goes to the run log (200 lines per location).

| Supported | |
| --- | --- |
| `k6` | `check`, `group`, `sleep`, `fail`, `randomSeed` |
| `k6/http` | `get`, `post`, `put`, `patch`, `del`, `head`, `options`, `request`, `asyncRequest`, `batch`, `file`, `cookieJar`, `expectedStatuses`, `setResponseCallback`, `url`; params `headers`, `cookies`, `tags`, `timeout`, `redirects`, `auth: 'basic'` (with the credentials in the URL; other schemes throw an error), `responseType`, `responseCallback`; responses with `status`, `body`, `headers`, `cookies`, `timings`, `json(selector)`, `error`, `error_code`, `remote_ip` |
| `k6/execution` | `vu`, `scenario`, `instance`, `test.abort()` |
| `k6/data` | `SharedArray` |
| `k6/encoding`, `k6/crypto` | base64, hashes, HMAC, `randomBytes` |
| `k6/timers` | `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval` |
| `k6/metrics` | `Counter`, `Gauge`, `Rate`, `Trend` (accepted, not recorded yet) |
| jslib | `k6-utils` (`randomIntBetween`, `randomItem`, `randomString`, `uuidv4`, `findBetween`), `url` |
| `open()` | Data files attached to the test, by name |

Not supported, with an error at save time: `k6/ws` and `k6/websockets` (use a WebSocket step),
`k6/browser` (use a browser step), `k6/net/grpc`, `k6/html`, `require()`, dynamic `import()`,
re-exports, and importing any module other than the ones above (local files, other URLs).
`res.html()` and digest or NTLM auth fail when the script calls them. Threshold selectors on custom
metrics or custom tags are skipped with a warning.

**Security.** A script is JavaScript, and Node's `vm` contexts and worker threads isolate VUs from
each other but are not a security boundary against the code itself. So scripts run on **private
locations** (your own runners) by default. An owner can allow them on the Opsvorn server
(`allowScriptsOnServer`) when everyone who can edit tests is trusted. Script tests are limited to
200 VUs per location (each VU is a worker thread, about 10 MB; scenarios are checked when you save
and the engine caps the total with a warning), and a VU that doesn't stop within 2 seconds of the
end (a CPU loop) is terminated.

## Breakpoint finder

**Find breaking point** runs the test's first scenario without browser VUs (its flow, data file
and think times) as a staircase of arrival rates: from
`startRate` iterations/s, adding `stepRate` per step, ramping for `rampDuration` seconds and then
holding each step for `stepDuration`, up to `maxRate` (at most 50 steps; defaults 10, 10, 30 s,
100, 5 s). `maxVUs` defaults to enough VUs for 2-second iterations at the top rate (at most 200 for
scripts).

Each hold window is judged on its own, skipping its first second, by the test's unfiltered
thresholds on `http_req_duration`, `http_req_failed` and `checks`. Dropping more than 5% of the
window's iterations (at least 2) also counts as broken: the target can't sustain that rate. The run
stops at the first broken step and reports:

- **Breaks at**: the target arrival rate of the first broken step, in **iterations/s**;
- **Max sustainable throughput**: the **requests/s** achieved at the highest step that held (a
  flow with three requests per iteration does about three times its iteration rate);
- every step's target rate, achieved req/s, p95, p99, failure rate and failing thresholds, drawn
  as a staircase chart.

## Comparing runs

Mark a run as the test's **baseline** (CI compares every run to it by default), or compare any
two runs from the run page. The comparison lines up p95, p99, average, TTFB p95, throughput and
iterations, with a regression flagged when a run is more than 10% worse, and error and check rates
with a 0.5 percentage-point tolerance, plus the thresholds of both runs side by side. Steps are
matched by step (or by scenario, group and name), with each step's p95 change and error rate.

The test page's **trend** chart covers the last 40 finished runs, labelled with their versions:
**Latency** (p95 and p99, with the test's latency thresholds as lines), **Throughput** and
**Errors**. The API's trend endpoint returns the last 30 by default.

## APM correlation and telemetry

Every request a load test sends carries a W3C `traceparent` whose trace ID starts with the run's
16-hex-digit prefix, and an `x-opsvorn-loadtest: <runId>` header. So:

- **View traces** on a run opens APM filtered to `trace_id:<prefix>*`: the server-side traces of
  exactly the requests this run sent;
- when the test names an APM service, the run's charts overlay that service's entry-span
  throughput, error rate and p95 during the run, so client-side and server-side latency sit on one
  chart;
- services can drop or sample the header in their own telemetry pipelines.

Runs also feed Opsvorn's own telemetry:

| Signal | |
| --- | --- |
| Change events | Run started and finished (source `loadtest`), on the timeline of the test's APM service (or its linked service), with the version |
| Per-second metrics | `loadtest.vus`, `loadtest.iterations`, `loadtest.dropped_iterations`, `loadtest.data_received`, `loadtest.data_sent`, `loadtest.checks` (`result:pass|fail`), tagged `test`, `test_id`, `run`, `location` and `service`; and per step `loadtest.http.reqs`, `loadtest.http.req_failed` and `loadtest.http.req_duration` (a distribution), also tagged `scenario` and `step` |
| Run metrics | `loadtest.run.passed`, `loadtest.run.p95`, `loadtest.run.rps`, `loadtest.run.fail_rate` at the end of each run, tagged with the `trigger` too |

So dashboards, notebooks and monitors can use load test data like any other metric.

## Schedules, notifications and paging

- **Schedules** are a five-field cron with a time zone, run by the leader. A scheduled run uses the
  test as saved.
- **Notifications** go to channels (set up under [Notification channels](notification-channels.md)) when `notify.on` is
  `always`, `failure` (failed or errored), `change` (the verdict differs from the previous run's)
  or `never`. They carry the verdict, requests, throughput, p95, failure rate, the failing
  thresholds and a link, deduplicated per test.
- **Paging**: when `notify.page` is on and the test has a service, a **scheduled** run that fails
  opens a high-severity alert on that service (deduplicated per test), which pages through the
  service's escalation policy. The next passing scheduled run resolves it. Manual and CI runs never
  page.

## CI

Create an API key (Profile → API keys, role responder or higher), then start a run and wait for
the verdict:

```sh
OPSVORN=https://opsvorn.example.com/api/v1
AUTH="Authorization: Bearer $OPSVORN_API_KEY"

# Start run (the trigger is "api"); override what differs per pipeline.
RUN=$(curl -fsS -X POST "$OPSVORN/load-tests/$TEST_ID/runs" -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"$REVIEW_APP_URL\",\"version\":\"$VERSION\",\"commit\":\"$GITHUB_SHA\"}" | jq -r .id)

# Wait for it: ?wait=N holds the request up to N seconds (max 300) while the run is active.
while :; do
  STATUS=$(curl -fsS "$OPSVORN/load-tests/runs/$RUN?wait=300" -H "$AUTH" | jq -r .status)
  [ "$STATUS" != queued ] && [ "$STATUS" != running ] && break
done

# Reports for the CI system, then fail the job unless the thresholds passed.
curl -fsS "$OPSVORN/load-tests/runs/$RUN/junit.xml" -H "$AUTH" -o loadtest-junit.xml
curl -fsS "$OPSVORN/load-tests/runs/$RUN/summary.json" -H "$AUTH" -o loadtest-summary.json
jq -e '.opsvorn.ok == true' loadtest-summary.json
```

`summary.json` uses the layout of k6's `--summary-export` (`metrics.http_req_duration["p(95)"]`,
`metrics.http_reqs.count`, thresholds as `{condition: failed}`), so tools that read k6 summaries
read it too, plus an `opsvorn` block with the run's id, URL, status, result, `ok`, version, commit,
thresholds and breakpoint. `junit.xml` has one test case per threshold (failures carry the
observed value) and the run's link.

## Distributed runs and private locations

A run can target up to 10 locations. Opsvorn splits each scenario's VUs, rate or iterations across
them (remainders go to the first locations), starts one task per location through the runner task
protocol (see [Long-running tasks](ARCHITECTURE.md#long-running-tasks-runnertasksts)) and merges what they report:
the per-second series by location and in total, and the summary from the merged histograms, so a
p95 across locations is a true p95, not an average of p95s. The summary also has a column per
location.

The built-in location runs in the Opsvorn server. **Private locations** are runners on your own
networks (`OPSVORN_URL=https://opsvorn.example.com OPSVORN_RUNNER_TOKEN=vgr_… pnpm runner`, with the
token from **Settings → Locations**), which take load test tasks when a task slot is free
(`OPSVORN_RUNNER_TASK_CONCURRENCY`, default 2). They run the same engine, report once a second
(never once per request) with a mergeable snapshot every 5 seconds, and stop promptly when a run
is stopped. If a location fails, for example because its runner went quiet for 90 seconds or
nobody picked its task up within 10 minutes, Opsvorn stops the other locations and the run ends as
`error`, with what they measured until then.

## API reference

All paths are under `/api/v1`.

| Method | Path | Role | |
| --- | --- | --- | --- |
| GET | `/load-tests` | viewer | Tests with their last run |
| POST | `/load-tests` | responder | Create: `{name, kind, description, tags, serviceId, apmService, config, secrets, locations, schedule, notify}` |
| GET / PATCH / DELETE | `/load-tests/:id` | viewer / responder | Read, update, delete with its runs. A PATCH with `secrets` replaces the whole map: a new value sets a secret, the mask (`••••••••`) keeps it, `null` or `""` deletes it, and names left out are deleted |
| POST | `/load-tests/:id/clone` | responder | Copy a test as "<name> (copy)", with its secrets and notifications and its schedule switched off. 201 |
| GET | `/load-tests/:id/export` | viewer | A portable JSON export (no secrets) |
| POST | `/load-tests/import/preview` | responder | `{source, content, operations?, keepStatic?}` (`keepStatic` keeps a HAR's static assets and third-party requests) or `{source: "monitor", monitorId}` → a draft test, step count, warnings and (OpenAPI) operations |
| POST | `/load-tests/import` | responder | Create a test from an Opsvorn export |
| POST | `/load-tests/script/analyze` | responder | `{script, baseUrl, variables, dataFiles}` → what Opsvorn reads from a k6 script: scenarios, thresholds, options, URLs, files, errors and warnings with line numbers |
| GET | `/load-tests/:id/runs` | viewer | A test's runs |
| POST | `/load-tests/:id/runs` | responder | Start: the overrides above, or `{mode: "breakpoint", breakpoint: {startRate, stepRate, stepDuration, maxRate, rampDuration?, maxVUs?}}`. 201 with the run |
| GET | `/load-tests/:id/trend` | viewer | `?limit=` (default 30): finished runs' p95, p99, req/s, failure rate, version |
| GET | `/load-tests/runs` | viewer | All runs: `?testId`, `?status` (`active`, `finished` or a status), `?limit`, `?before` |
| GET | `/load-tests/runs/:runId` | viewer | The run: config, live state or summary, thresholds, logs, breakpoint, baseline and previous run. `?wait=N` long-polls while it is active |
| GET | `/load-tests/runs/:runId/series` | viewer | Per-second points: `?location`, `?since` (elapsed seconds), `?maxPoints` |
| GET | `/load-tests/runs/:runId/apm` | viewer | The APM overlay for the run's window |
| GET | `/load-tests/runs/:runId/compare` | viewer | Against `?baseline=<runId>`, or the test's baseline |
| GET | `/load-tests/runs/:runId/junit.xml`, `/summary.json` | viewer | CI reports |
| POST | `/load-tests/runs/:runId/stop` | responder | Graceful stop |
| PATCH | `/load-tests/runs/:runId` | responder | `{note?, baseline?}` |
| DELETE | `/load-tests/runs/:runId` | responder | Delete a finished run |
| GET / PUT | `/load-tests/settings` | viewer / owner | The limits above |
| GET / POST | `/load-tests/allowlist` | viewer / admin | Entries; add `{host, method, note}` |
| PATCH / DELETE | `/load-tests/allowlist/:id` | admin | Change the method or note, remove |
| POST | `/load-tests/allowlist/:id/verify` | admin | Check the DNS or file proof now |

Starting a run with an API key records the trigger `api`; from the UI it is `manual`; schedules
record `schedule`.

## Web UI

| Page | |
| --- | --- |
| `/load-tests` | Tabs. **Tests**: tiles for load tests, runs going now, runs and pass rate over 7 days, then the tests with their load, last run, a sparkline of recent p95s, schedule, **Run now** and a menu (run with options, edit, clone, export JSON, delete). **Runs**: everything running and finished. **Allowlist** and **Settings** (the limits and the k6 switch) |
| `/load-tests/new`, `/load-tests/:id/edit` | The editor: templates and import, scenarios and executors with a live load-shape preview, the flow editor (steps, checks, extraction, think time), or the script editor for k6 tests with what Opsvorn reads from the script; variables, secrets, data files, thresholds, options, schedule and notifications |
| `/load-tests/:id` | The test: its plan, the trend, the runs, CI snippets, **Run now** (with overrides) and **Find breaking point** |
| `/load-tests/runs/:runId` | A run, live or finished: stat tiles, charts with the APM overlay, then thresholds, timings, steps, status codes, checks, errors, scenarios, locations, WebSockets, browser pages, the breakpoint staircase and the log; downloads in the menu |
| `/load-tests/runs/:runId/compare` | Two runs side by side |

## Data model

| Table | |
| --- | --- |
| `load_tests` | The test: `kind` (`flow` or `script`), `config` (JSON `LoadTestConfig`), sealed `secrets`, `schedule`, `notify`, `baseline_run_id`, `next_run_at` |
| `load_test_runs` | A run: status, result, trigger, mode, the config it used and its overrides, per-location task state, `live` while running, `summary` and raw per-location `snapshot` (mergeable histograms) when finished, `breakpoint`, logs, and the headline numbers (`reqs`, `rps`, `p95`, `fail_rate`, `vus_max`) for lists and trends |
| `load_test_points` | One row per run, location and second: the per-second series |
| `load_test_targets` | The allowlist: host, method, token, verification state |

Owner limits are stored in the settings table under `loadtest.settings`.

## Dev data

`PORT=4013 pnpm --filter @opsvorn/server exec tsx scripts/dev-loadtest.ts` starts Opsvorn in memory
with a small fake shop on a loopback port (allowlisted) and the demo story from
`scripts/demo-loadtest.ts`, which `pnpm demo` also seeds:

- **Checkout API — peak traffic**: the test CI starts after every checkout deploy. Runs #1–#3 pass
  (#2, the release gate for 2.14.3, is the baseline). Run #4, the post-deploy gate for 2.15.0
  (deployed 3h07m before the demo starts), failed: "Place order" p95 went from about 170 ms to
  about 600 ms at 60 VUs, because 2.15.0 added a `SELECT … FOR UPDATE` on the order row. Run #5 is
  the breakpoint search Grace ran afterwards: 2.15.0 holds 15 iterations/s and breaks at 20.
- **Checkout smoke — nightly**: five shoppers for a minute, every night at 02:00 UTC (too few to
  queue on the lock, so it passes), paging checkout's on-call when it fails.
- **Search — spike**: ramps to 40 searchers in 20 seconds. Katherine stopped it at 52 s: "Search
  p95 went past a second at 40 VUs: stopped before it hurt the shared cluster".
- **Storefront — k6 script**: the k6 script from the team's old CI setup, imported unchanged (two
  scenarios: shoppers browse and search while buyers place two orders a second). It has no runs
  yet. The dev server allows scripts on the server so it can run there; `pnpm demo` keeps the
  default (off), so running it in the demo asks for a private location.

Past runs are simulated through the real aggregator, threshold and breakpoint code, so their
summaries, charts and comparisons are what real runs of these tests would store. Every test can
also really run against the shop from the UI. Nothing traces the fake shop, so the dev server
answers the APM overlay's span queries for `checkout` and `search` from a model: steady background
traffic plus the requests the load tests sent, with server time at about 90% of client time.

## Limits and measured throughput

How much load one location can generate, measured by running the engine directly against a
minimal local HTTP server in a separate process (one GET and one status check per iteration,
10 seconds per case, keep-alive on). The machine was an 8-core M1 Pro laptop with 16 GB and
Node 20, **shared with other heavy jobs** (load average 24–38 during the runs), so treat these as
floors rather than ceilings:

| Case | Requests | Throughput | Failed | p50 / p95 / p99 | Extra memory |
| --- | --- | --- | --- | --- | --- |
| Flow, `constant-vus` 50 VUs | 56 276 | 5 610 req/s | 0 | 7.3 / 15.7 / 29.2 ms | +67 MB |
| Flow, `constant-vus` 200 VUs | 51 381 | 5 102 req/s | 0 | 35.5 / 63.9 / 102.1 ms | +39 MB |
| Flow, `constant-arrival-rate` 1 000/s | 9 993 | 999 req/s (0 dropped) | 0 | 1.0 / 21.1 / 61.6 ms | +6 MB |
| k6 script, 50 VUs | 29 981 | 2 967 req/s | 0 | 5.2 / 16.3 / 33.2 ms | +538 MB |

What this means in practice:

- On this machine one location topped out at about 5 000 simple requests per second (expect more
  on an idle machine and fewer with large bodies or TLS). Past that point more VUs only add
  latency (compare the 50- and 200-VU rows). For more load, split the run across locations.
- The open model holds its rate exactly when the target keeps up, with almost no memory.
- Flow VUs share the process's event loop and cost little memory (200 VUs added 39 MB). k6
  script VUs are worker threads at about 10.8 MB each, which is why script tests are capped at
  200 VUs per location.
- The engine's own numbers are from client-side timings, so a busy load generator inflates
  latency. Watch the generator's CPU (or the server p95 from the APM overlay) before trusting a
  p99 measured near these limits.

## Known limitations

- Runs are kept until deleted: there is no retention policy yet.
- Breakpoint results mix units: "breaks at" is a target iteration rate, "max sustainable" is
  achieved requests per second (labelled as such in the UI).
- k6 scripts: custom metrics (`k6/metrics`) are accepted but not recorded; `SharedArray` is built
  once per VU rather than shared; `options` are read when the script is saved, not at run time;
  `setup()` and `teardown()` run once per location in distributed runs; the unsupported modules
  are listed above.
- Iteration-based executors plan for their `maxDuration` (10 minutes by default), so the planned
  duration and progress bar overstate runs that finish early.
- Browser steps need Chromium wherever the run executes (as browser monitors do).
