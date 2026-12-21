# Continuous profiler

Opsvorn stores continuous profiles from your services and turns them into flame graphs, top-function
tables, differential flame graphs between versions or time ranges, per-endpoint breakdowns, and code
hotspots for a single span in the trace view. It accepts the formats your profilers already send:

- the Datadog profiler multipart upload, which every Datadog tracing library sends through the Agent;
- the Pyroscope `/ingest` API that the Pyroscope SDKs use;
- plain pprof, folded stacks and V8 `.cpuprofile` files on a native endpoint.

Profiles are merged on the server, so a flame graph covers every upload in the selected time range
rather than a single sample. Opsvorn can profile itself with the same pipeline.

Everything runs in the Opsvorn server on the same database as the rest of the product: embedded PGlite
by default, or Postgres 16. No extensions are needed.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/profiling/` | Decoders (pprof, Datadog multipart, folded, `.cpuprofile`), store, queries, rollup, retention, self-profiler, intake routes |
| `apps/server/src/api/profiling.ts` | REST API under `/api/v1/profiles` |
| `apps/server/src/shared/profiling.ts` | API types shared with the web app (`@shared/profiling`) and the profile type catalog |
| `apps/web/src/pages/profiling/` | UI under `/profiling`, with the canvas flame graph |
| `apps/web/src/pages/apm/trace/SpanDetail.tsx` | The **Code hotspots** tab of a span in the trace view |
| `apps/server/scripts/dev-profiling.ts` | Dev server with realistic profiles from four services |
| `apps/server/test/profiling-*.test.ts` | Tests |

```mermaid
flowchart LR
  dd[Datadog profilers<br>via the Agent] -->|"/api/v2/profile"| I[profiling intake]
  py[Pyroscope SDKs] -->|"/ingest"| I
  nat[pprof / folded / .cpuprofile] -->|"/v1/profiles"| I
  self[Opsvorn self-profiler] --> W
  I --> D[decode + map sample types<br>pprof.ts, folded.ts, cpuprofile.ts]
  D --> W[writeProfiles<br>store.ts]
  W --> F[(profile_frames<br>profile_stacks)]
  W --> P[(profiles)]
  W --> S[(profile_span_samples)]
  W --> M[(metrics<br>profiling.*)]
  R[profiling-rollup loop] --> P
  R --> H[(profile_rollups<br>hourly)]
  X[profiling-retention loop] --> P
  X --> H
  X --> S
  X --> F
  API["/api/v1/profiles"] --> H
  API --> P
  API --> S
  API --> F
```

## Sending profiles

All three intake routes live on the same origin as the rest of the intake (see
[Ingesting telemetry](ingest.md)), use the same body limits and gzip/deflate handling, and record
usage under the `profiles` signal on **Data sources → Usage**.

### Authentication

Every upload needs an ingest key (`vgi_…`), sent in any of the forms the intake accepts:

| Form | Used by |
| --- | --- |
| `DD-API-KEY: vgi_…` | The Datadog Agent (it sends its `api_key`) |
| `Authorization: Bearer vgi_…` | curl, the native endpoint |
| HTTP Basic, the key as the password and any username | Pyroscope SDKs (`basic_auth_password`) |

### Datadog profilers, through the Datadog Agent

Datadog tracing libraries upload profiles to the local Agent, which adds the API key and forwards
them to its profiling intake URL. The Go, Python, Node.js, Ruby, .NET and PHP libraries upload pprof,
which Opsvorn reads. `dd-trace-java` uploads JFR recordings, which Opsvorn doesn't decode yet (see
[Java](#java)). Point the Agent's URL at Opsvorn:

```yaml
# /etc/datadog-agent/datadog.yaml
api_key: <VIGIL_INGEST_KEY>
apm_config:
  enabled: true                                              # the profiling proxy runs in the trace-agent
  profiling_dd_url: https://opsvorn.example.com/api/v2/profile # used verbatim: include the path
```

Or with environment variables: `DD_API_KEY=<VIGIL_INGEST_KEY>` and
`DD_APM_PROFILING_DD_URL=https://opsvorn.example.com/api/v2/profile`.

To keep sending profiles to Datadog and send a copy to Opsvorn, for example during a migration, add Opsvorn
as an additional endpoint instead. The value maps each URL to the API keys to send with it:

```yaml
apm_config:
  profiling_additional_endpoints:
    "https://opsvorn.example.com/api/v2/profile":
      - <VIGIL_INGEST_KEY>
```

(`DD_APM_PROFILING_ADDITIONAL_ENDPOINTS='{"https://opsvorn.example.com/api/v2/profile": ["<VIGIL_INGEST_KEY>"]}'`.)

Then enable the profiler in the library as usual (`DD_PROFILING_ENABLED=true`, plus `DD_SERVICE`,
`DD_ENV` and `DD_VERSION`, which become the profile's service, env and version).

Notes:

- The Agent forwards the body unchanged, adds `DD-API-KEY` and an `X-Datadog-Additional-Tags`
  header (its host tags, which Opsvorn adds to the profile's tags; its `default_env` is used when the
  tracer sets no env), and replaces Opsvorn's `202` with `200` for the tracer.
- Opsvorn also accepts `/profiling/v1/input`, the path the tracers post to on the Agent, with the same
  body, so a Datadog-compatible proxy can forward without rewriting the path. The Agent logs a
  deprecation warning if its URL ends in `v1/input`; prefer `/api/v2/profile`.
- Without a Datadog Agent, point the tracer at Opsvorn's
  [APM agent port](../ingest/datadog-apm.md) (`DD_TRACE_AGENT_URL`): it serves
  `/profiling/v1/input` as the Agent would, so the profiler uploads there with the traces.
- The setting names above come from the Agent source (`apm_config.profiling_dd_url`,
  `apm_config.profiling_additional_endpoints`). This build was tested with recorded multipart uploads,
  not with a running Agent.
- With `apm_config.enabled: true` the Agent also forwards **traces** to `apm_config.apm_dd_url`, which
  defaults to Datadog. Opsvorn doesn't ingest the Agent's trace format. For code hotspots you want the
  spans in Opsvorn too: point `apm_config.apm_dd_url` at an OpenTelemetry Collector with the `datadog`
  receiver (it accepts the Agent's `/api/v0.2/traces` payloads and keeps the tracer's span ids) and
  export OTLP from the Collector to Opsvorn. Otherwise keep `apm_dd_url` pointing at Datadog or at a
  sink you control.

**The upload.** A `multipart/form-data` body with:

- an `event` part: JSON with `attachments` (file names), `start` and `end` (RFC 3339), `family` (the
  runtime) and `tags_profiler` (`service:checkout,env:prod,version:1.43.0,host:web-1,…`);
- one part per attachment, a pprof file (gzipped or not) such as `cpu.pprof`, `delta-heap.pprof`,
  `wall.pprof`, `delta-mutex.pprof` or `goroutines.pprof`.

The older layout (`data[<name>]` / `types[<name>]` parts, `tags[]`, `recording-start` and
`recording-end` fields) is read too. Attachments Opsvorn can't read are skipped with a warning instead
of failing the upload: JFR recordings (`.jfr`), JSON side files such as `metrics.json` and
`code-provenance.json`, and a second attachment of a type already in the upload. The reply is
`202 {}`, or `202 {"warnings": [...]}` when something was skipped.

### Pyroscope SDKs

`POST /ingest` takes the Pyroscope ingest API, so the Pyroscope SDKs that send pprof or folded
stacks (Go, Python, Ruby, Node.js, .NET, Rust) work with only their server address and credentials
changed:

```go
pyroscope.Start(pyroscope.Config{
  ApplicationName:   "checkout",
  ServerAddress:     "https://opsvorn.example.com",
  BasicAuthUser:     "vigil",
  BasicAuthPassword: os.Getenv("VIGIL_INGEST_KEY"),
  Tags:              map[string]string{"env": "prod", "version": "1.43.0"},
})
```

```python
pyroscope.configure(
    application_name="search",
    server_address="https://opsvorn.example.com",
    basic_auth_username="vigil",
    basic_auth_password=os.environ["VIGIL_INGEST_KEY"],
    tags={"env": "prod", "version": "2.7.0"},
)
```

Query parameters:

| Parameter | Meaning |
| --- | --- |
| `name` | `app.type{label=value,…}`. The app becomes the service (a `service_name` label wins); a known type suffix (`.cpu`, `.alloc_space`, `.inuse_space`, `.mutex_duration`, `.block_count`, `.goroutines`, `.exceptions`, …) sets the profile type. |
| `from`, `until` | Unix seconds (milliseconds and nanoseconds are detected). `until` defaults to now and `from` to `until` − 10 s. |
| `format` | `folded` (the default for text bodies), `lines`, or `pprof` (the default for multipart bodies). |
| `sampleRate` | Samples per second of folded CPU stacks (default 100); each sample counts as `1e9 / sampleRate` ns. |
| `spyName` | Sets the runtime (`gospy` → go, `pyspy` → python, `rbspy` → ruby, …). |
| `units`, `aggregationType` | Pick the type of folded uploads whose name has no type suffix (`objects` + `average` → live objects, and so on). |

Labels map to dimensions: `env`/`environment`/`deployment.environment` → env,
`version`/`service_version`/`service.version` → version, `host`/`hostname`/`host.name` → host. Every
label except internal `__…` ones is also kept as a tag. pprof uploads may be raw, gzipped, or a
multipart body with a `profile` part and an optional `sample_type_config` part, which selects and
renames sample types the way the Pyroscope server does. The reply is `200` with an empty body.

### Native endpoint

`POST /v1/profiles` takes one profile file and describes it with query parameters:

| Parameter | Meaning |
| --- | --- |
| `service` | Required |
| `env`, `version`, `host`, `runtime` | Optional dimensions |
| `start` | Profile start: Unix seconds, milliseconds or nanoseconds, or ISO 8601. Default: the time in the profile, else now minus the duration. |
| `duration` | Milliseconds. Default: the duration in the profile. |
| `tags` | `key:value,key:value` |
| `type` | Profile type for folded uploads (default `cpu`), or a hint for pprof (`block` makes Go `contentions`/`delay` block profiles rather than mutex profiles) |
| `unit`, `sampleRate` | For folded time profiles: `samples` (with `sampleRate`, default 100 Hz) or a time unit (`ns`, `us`, `ms`, `s`) |

The body is chosen by content type, or sniffed when it is missing or `application/octet-stream`:

- **pprof**, gzipped or raw, as written by Go's `runtime/pprof`, `pprof` exporters and most profilers;
- **folded stacks** (`text/plain`): one `frame;frame;frame value` line per stack, root first, as
  written by `stackcollapse-*`, async-profiler's `collapsed` output or `py-spy record -f raw`;
- **V8 `.cpuprofile`** (`application/json`): from Chrome DevTools, `node --cpu-prof` or the inspector
  `Profiler.stop` call.

```sh
# A Go CPU profile
curl -s "http://localhost:6060/debug/pprof/profile?seconds=30" -o cpu.pb.gz
curl -X POST "https://opsvorn.example.com/v1/profiles?service=checkout&env=prod&version=1.43.0&host=$(hostname)" \
  -H "Authorization: Bearer <VIGIL_INGEST_KEY>" -H "content-type: application/octet-stream" \
  --data-binary @cpu.pb.gz

# Folded stacks sampled at 99 Hz
curl -X POST "https://opsvorn.example.com/v1/profiles?service=search&type=cpu&sampleRate=99&duration=60000" \
  -H "Authorization: Bearer <VIGIL_INGEST_KEY>" -H "content-type: text/plain" --data-binary @stacks.folded

# A Node.js CPU profile (written when the process exits)
node --cpu-prof --cpu-prof-dir=prof app.js
f="$(ls -t prof/*.cpuprofile | head -1)"
curl -X POST "https://opsvorn.example.com/v1/profiles?service=frontend&runtime=node" \
  -H "Authorization: Bearer <VIGIL_INGEST_KEY>" -H "content-type: application/json" --data-binary @"$f"
```

The reply is `202` with a summary of what was stored:

```json
{
  "uploadId": "4c2f…",
  "start": "2026-12-13T10:00:00.000Z",
  "durationMs": 30000,
  "profiles": [{ "type": "cpu", "unit": "nanoseconds", "total": 3120000000, "stacks": 412, "samples": 312 }],
  "spanSamples": 0,
  "skippedTypes": [],
  "warnings": []
}
```

### Java

Both Java profilers in common use, `dd-trace-java` and the Pyroscope Java agent, upload JFR, which
Opsvorn doesn't decode yet: their uploads are skipped with a warning (Datadog) or rejected with `415`
(Pyroscope `format=jfr`). Until then, profile Java services with
[async-profiler](https://github.com/async-profiler/async-profiler) and send pprof or folded stacks to
the native endpoint:

```sh
asprof -d 60 -e cpu -i 10ms -o collapsed -f cpu.folded <pid>   # sample counts at 100 Hz
curl -X POST "https://opsvorn.example.com/v1/profiles?service=order-worker&runtime=java&type=cpu&sampleRate=100&duration=60000" \
  -H "Authorization: Bearer <VIGIL_INGEST_KEY>" -H "content-type: text/plain" --data-binary @cpu.folded

# or convert a JFR recording to pprof
jfrconv -o pb.gz recording.jfr profile.pb.gz
```

### Profile types

Each pprof sample type becomes one stored profile. Types are mapped to a common catalog so the same
question ("where does CPU go?") works across runtimes:

| Type | Unit | Sources |
| --- | --- | --- |
| `cpu` | ns | `cpu`, `cpu-time`; Go's `samples` × period; folded samples × `1e9 / sampleRate` |
| `wall` | ns | `wall`, `wall-time` |
| `alloc-objects`, `alloc-space` | count, bytes | `alloc_objects`/`alloc_space`, `alloc-samples`/`alloc-size` |
| `inuse-objects`, `inuse-space` | count, bytes | `inuse_objects`/`inuse_space`, `heap-live-samples`/`heap-live-size`, `objects`/`space` |
| `lock-count`, `lock-time` | count, ns | `contentions`, `delay`, `lock-acquire`, `lock-acquire-wait` |
| `block-count`, `block-time` | count, ns | Go block profiles (`block.pprof`, or `type=block`) |
| `exceptions` | count | `exception-samples` |
| `goroutines`, `threads` | count | `goroutine`, `thread` |

Other sample types are kept under their own (sanitized) name. Redundant types are dropped: a profile
that has both `cpu` time and CPU `samples` keeps only the time. Time units are normalized to
nanoseconds. Live heap, goroutines and threads are snapshots, so merging several of them averages
instead of summing; everything else sums.

### Span labels and code hotspots

When a sample carries span labels, Opsvorn also stores it per span so the trace view can show what a
single request spent its time on:

| Label | Set by | Meaning |
| --- | --- | --- |
| `span id` | Datadog profilers | The active span (decimal or hex, 64-bit) |
| `local root span id` | Datadog profilers | The service's entry span |
| `trace endpoint`, `trace resource` | Datadog profilers | The endpoint (the entry span's resource) |
| `span_id`, `span_name` | Pyroscope OpenTelemetry integrations | The root span of the service, and its name |

Samples are grouped by (span, root span, endpoint) up to 4,000 groups per upload. That powers three
things: **Code hotspots** on a span in the trace waterfall, the **Endpoints** breakdown in the
explorer, and the `endpoint` filter of every query.

## Data model

Stacks are interned: every distinct frame and every distinct stack is stored once, and a profile is a
compact list of `(stack id, value)` pairs.

### `profiles`

One row per profile type in an upload.

| Column | Notes |
| --- | --- |
| `id`, `upload_id` | `upload_id` groups the profiles of one upload |
| `service`, `env`, `version`, `host`, `runtime` | Dimensions; empty string when unknown |
| `type`, `unit`, `period` | See [Profile types](#profile-types) |
| `start`, `duration_ms` | Profiling window |
| `total`, `stacks`, `samples` | Sum of values, distinct stacks, sample count |
| `tags` | `jsonb`, at most 64 |
| `source` | `datadog`, `pyroscope`, `pprof` or `self` |
| `size_bytes` | Size of the upload the profile came from |
| `data` | `bytea`: varint-encoded `(stack id, value)` pairs |
| `rolled_up` | Set once the hour is merged into `profile_rollups` |

Indexes: `(service, type, start)`, `start`, `upload_id`, and a partial index on rows still waiting
for a rollup.

### `profile_rollups`

One merged profile per hour and `(service, type, env, version, host)`, primary key
`(service, type, bucket, env, version, host)`, with `unit`, `profiles` (how many were merged),
`total`, `duration_ms` and `data`. A query over a long range reads one row per hour and dimension
instead of every upload.

### `profile_frames` and `profile_stacks`

- `profile_frames`: `name`, `file`, `line`, unique `hash`, and `seen_day`.
- `profile_stacks`: `frames int[]` (root → leaf), unique `hash`, and `seen_day`.

`seen_day` is refreshed at most once a day per id, which lets retention delete frames and stacks that
no profile uses any more without a reference count.

### `profile_span_samples`

One row per (profile, span group): `profile_id`, `service`, `type`, `ts`, `span_id`, `root_span_id`,
`endpoint`, `total` and `data` (the samples of that group). Indexed by span, root span,
`(service, endpoint, ts)`, profile and `ts`.

## Queries

Every query takes a **selection**: `service` and `type` (required), `from`/`to` (default: the last
hour), and optional `env`, `version`, `host`, `tags` (`key:value`), `endpoint` and `uploadId`.

- **Merging.** Whole hours come from `profile_rollups` when the selection doesn't filter by tags,
  endpoint or upload; partial hours, hours not rolled up yet, and filtered queries read the raw
  profiles. Stack values are summed into one map, so the cost grows with distinct stacks, not
  with the number of uploads.
- **Flame graph.** The merged stacks become a call tree, pruned to a node budget (`maxNodes`,
  default 5,000, at most 20,000): the most significant nodes are kept and each parent's pruned
  children are folded into one `[other]` child, so totals stay exact. `focus` re-roots the tree on
  every call of a function: `callees` shows what it calls, `callers` shows who calls it (an inverted
  tree).
- **Top functions.** Self and total time per function (a recursive function counts once in total),
  sortable, searchable, up to 1,000 rows.
- **Diff.** Two selections (A, baseline, and B) are merged into one tree with both values per node.
  Colors compare each node's **share of its side's total**, so a version with more traffic isn't
  red everywhere: red means B spends a larger fraction there, green a smaller one.
- **Timeline.** The selection's total per time step (about 120 points, from 1 minute to 1 day per
  step), optionally grouped by version, host or env (top 10 series). Time profiles are shown as cores
  (`valueUnit: "cores"`), other summed types as per-second rates, and snapshot types (live heap,
  goroutines, threads) as averages.
- **Endpoints.** Total and request count per endpoint, from the span groups.
- **Span hotspots.** The samples of one span. For a service entry span Opsvorn uses the
  `local root span id` label, which covers the whole request on that service; for other spans, the
  span itself and its descendants on the same service.

## HTTP API

Under `/api/v1`, for any signed-in user (viewer and above). `from` and `to` are epoch milliseconds;
`to` defaults to now, `from` to one hour before `to`, and longer ranges than 90 days keep their end.

| Route | Purpose |
| --- | --- |
| `GET /profiles/services` | Services with profiles: types, runtimes, envs, versions, hosts, last upload (default: last 24 h) |
| `GET /profiles/flamegraph` | Merged flame graph for a selection; `focus`, `focusMode=callees\|callers`, `maxNodes`. `POST` takes the same as JSON. |
| `GET /profiles/top` | Top functions: `sort=self\|total\|name`, `limit` (≤ 1,000), `search` |
| `POST /profiles/diff` | `{a: selection, b: selection, maxNodes}` → differential tree |
| `GET /profiles/timeline` | `groupBy=none\|version\|host\|env`, `step` |
| `GET /profiles/endpoints` | Endpoint breakdown |
| `GET /profiles/list` | Uploads, newest first, with `cursor` and `limit` (≤ 200) |
| `GET /profiles/uploads/:uploadId/pprof` | One upload as gzipped pprof |
| `GET /profiles/download` | The merged selection as gzipped pprof, for `go tool pprof` or speedscope |
| `GET /profiles/span/:spanId` | Code hotspots of a span: `traceId`, `type`, `maxNodes` |

The `search` parameter of `/profiles/top` matches a case-insensitive substring of the function name
or file. A flame graph response looks like this (the `tree` arrays are parallel, one entry per node in
depth-first order):

```json
{
  "type": "cpu", "unit": "nanoseconds", "aggregation": "sum", "from": 1765612800000, "to": 1765627200000,
  "profiles": 717, "durationMs": 43020000, "total": 9.1e12, "totalNodes": 3112, "focusTotal": null, "tookMs": 45,
  "tree": {
    "names": ["root", "main.main", "net/http.(*conn).serve"],
    "files": ["", "/app/main.go", "net/http/server.go"],
    "fn": [0, 1, 2], "parent": [-1, 0, 1], "self": [0, 1.2e9, 3.4e8], "total": [9.1e12, 2.3e10, 8.8e12]
  },
  "top": [{ "name": "regexp.(*Regexp).doExecute", "file": "regexp/exec.go", "self": 6.1e11, "total": 7.9e11 }]
}
```

```sh
FROM=$(( $(date +%s) * 1000 - 4 * 3600 * 1000 ))
curl -s -b cookies.txt "https://opsvorn.example.com/api/v1/profiles/top?service=checkout&type=cpu&from=$FROM&limit=10"
curl -s -b cookies.txt -o checkout.pb.gz "https://opsvorn.example.com/api/v1/profiles/download?service=checkout&type=cpu&version=1.43.0"
go tool pprof -top checkout.pb.gz
```

## Profile-derived metrics

Each stored profile also writes a gauge at its start time, tagged with `service`, `env`, `version`
and the profile's host, so you can chart and alert on them like any metric:

| Metric | From | Unit |
| --- | --- | --- |
| `profiling.cpu.cores` | CPU profiles: CPU time / wall-clock duration | cores |
| `profiling.alloc.bytes_per_second` | Allocation profiles | bytes/s |
| `profiling.heap.live_bytes` | Heap profiles | bytes |
| `profiling.goroutines` | Goroutine profiles | count |

Metrics are written for profiles up to one day old.

## Self-profiling

Set `VIGIL_SELF_PROFILE=1` (or `true`, `yes`, `on`) and the Opsvorn server profiles itself with the
Node.js inspector: it records CPU for 10 s out of every 60 s at a 10 ms sampling interval and stores
the result as service `vigil` (env from `VIGIL_ENV` or `NODE_ENV`, version from `package.json`, host
from the hostname, tag `process.pid`, source `self`). Every instance profiles itself; the host and
`process.pid` tell replicas apart.

Measured overhead on an Apple M1 Pro with a CPU-bound JSON workload:

- throughput while recording: −0.7 %, within run-to-run noise;
- stopping, converting and storing a recording: 17–80 ms of CPU (the first one includes JIT warm-up);
- about 110 ms of CPU per minute in total, roughly 0.2 % of one core.

Because only 10 s of every minute is recorded, the Explorer timeline (CPU nanoseconds divided by the
bucket length) shows `vigil` at about a sixth of its real CPU use. The flame graph proportions, the
per-process values on Compare and the `profiling.cpu.cores` metric divide by the recording length and
are exact.

## UI

**Profiler** in the sidebar opens `/profiling`.

**Explorer** (`/profiling`). Pick a service and profile type, and optionally an env, version, host
or endpoint.

- The **timeline** shows the selection over time, as a total or one line per version, host or env.
  Lines are ordered and coloured by version (in the order they first appeared), host or env name
  rather than by size, so colours don't jump around as the data changes; `Other` comes last.
- The **flame graph** is drawn on a canvas. Click a frame to zoom into it, use the breadcrumb or `Esc`
  to zoom out, and hover for self and total values. Arrow keys move between frames and `Enter` zooms.
- **Search** (`/regex/` supported) highlights matching frames, dims the rest and shows the matched
  share of the total.
- **Top functions** lists self and total values with bars; each row can highlight the function in the
  flame graph or open **callers and callees** (a sandwich view) for it.
- **Endpoints** shows where time goes per endpoint; clicking one filters everything to it.
- **Download** saves the merged selection as gzipped pprof.

**Compare** (`/profiling/compare`). Compare two versions, or the same selection against an earlier
period (the previous period, 1 hour, 1 day or 1 week earlier). The differential flame graph is red
where the comparison spends a larger share and green where it spends less, and the table lists the
functions that changed most, with their callers and callees. When one side has no profiles, the page
says which instead of drawing a diff against nothing.

**Profiles** (`/profiling/profiles`). Every upload, newest first, with its profile types, env and
version, host, source, duration and size. Click one to open it in the explorer, or download it as
pprof.

**APM.** The APM section has a **Profiler** tab, and a service page that has profiles shows a
**Profiles** button that opens the explorer for that service, env and version.
In the trace view, a span with profiling samples gets a **Code hotspots** tab: its top functions by
self time and a small flame graph, with a link to the full explorer.

Every view keeps its state in the URL, so links can be shared:

- explorer: `service`, `type`, `env`, `version`, `host`, `endpoint`, `upload`, `focus`, `group`,
  and the time range (`t` for a relative range, or `from`/`to`);
- compare: `mode=versions|time`, `a`, `b` (versions), `shift` (time).

## Dev data

```sh
PORT=4003 pnpm --filter @vigil/server exec tsx scripts/dev-profiling.ts
```

This starts a server with four services, each rolling out a new version partway through the window,
so every comparison has a story:

| Service | Runtime | Sent as | Versions | What changed |
| --- | --- | --- | --- | --- |
| `checkout` | Go | Datadog multipart | 1.42.0 → 1.43.0 | Compiles a regexp per rule match (`regexp.MustCompile`) and round-trips carts through JSON: about +0.17 cores, allocations 25.6 → 54.6 MB/s |
| `order-worker` | Java | pprof | 3.14.1 → 3.15.0 | A synchronous audit trail (`AuditTrail.record`): more CPU, allocations and lock contention |
| `search` | Python | Pyroscope (CPU as pprof; wall, allocations and exceptions folded) | 2.6.0 → 2.7.0 | An improvement (cached regexps), except that `/suggest` now tokenizes |
| `frontend` | Node.js | pprof | 5.2.0 → 5.3.0 | Renders a recommendations rail (`RecommendationsRail`): more CPU, live heap 120 → 138 MB |

It backfills `PROFILING_HOURS` hours (default 4, at most 24; about a minute for 4 hours), then keeps
uploading every minute through the real intake routes. Requests write matching traces, so code
hotspots and endpoints work. Self-profiling is on, so `vigil` shows up too. `PROFILING_SEED` (default
42) makes the data reproducible.

## Retention and background jobs

Profiles are kept for **Data sources → Retention → Profiles** days (default 7, from 1 to 90). Uploads
that start before the retention window are rejected with `400`.

| Loop | Every | What |
| --- | --- | --- |
| `profiling-rollup` | 5 min (first after 60 s) | Merges each finished hour, 5 minutes after it ends, into `profile_rollups`. Works in batches of 500 profiles, at most 5 s per run, so a backlog catches up over a few runs. |
| `profiling-retention` | 10 min (first after 90 s) | Deletes expired profiles, span samples and rollups in batches of 5,000 (at most 200 per run), then frames and stacks not seen for 2 days beyond the retention. |

Both run on the leader instance only. Raw profiles are kept after the rollup (marked `rolled_up`)
because tag, endpoint and upload filters, partial hours and downloads need them.

## Performance

- Merging: 60 profiles of 3,000 distinct stacks each (the test in `profiling-api.test.ts`), on
  PGlite: written in 3.6 s; flame graph in 413 ms cold and 291–301 ms warm, 28,394 nodes before
  pruning.
- Dev data, PGlite: a 4-hour CPU flame graph of `checkout` (717 profiles of about 490 stacks) takes
  45 ms.
- Frame and stack ids are cached in a 250,000-entry LRU, so steady-state uploads only insert new
  frames and stacks.

## Limits and known gaps

**Limits.** Bodies follow the intake limits (`VIGIL_INTAKE_MAX_BODY_MB`, default 16;
`VIGIL_INTAKE_MAX_DECOMPRESSED_MB`, default 64). Per upload:

| Limit | Value | When exceeded |
| --- | --- | --- |
| pprof samples / locations / functions / strings | 2M / 1M / 1M / 2M | `413` |
| Distinct stacks per profile | 20,000 | The smallest are merged into a `[truncated stacks]` frame |
| Stack depth | 256 frames | Deeper stacks keep their leaf frames under a `[truncated]` root |
| Span groups | 4,000 | The rest stay in the profile but not in code hotspots |
| Multipart | 128 parts, 16 KB of headers per part | `413` / `400` |
| Start time | at most 10 minutes in the future | Clamped to now |
| Query range | 90 days | The range keeps its end and is cut to 90 days |

**Known gaps.**

- JFR recordings are not decoded, which leaves out the Java profilers' default output (see
  [Java](#java) for the workaround). zstd and lz4 bodies and the Pyroscope `trie`/`tree` formats are
  rejected with `415`.
- Only the Pyroscope `/ingest` API is served: Grafana Alloy's `pyroscope.write` (the push API),
  OTLP profiles and the Pyroscope eBPF profiler can't send to Opsvorn yet.
- Datadog-format traces aren't ingested, so code hotspots for Datadog tracers need their spans sent
  through OpenTelemetry (see the Agent notes above).
- The Agent forwarding path was checked against the Agent's source, not a running Agent.
- Folded stacks have no line numbers.
- The original upload bytes are not kept; downloads are re-encoded from the stored stacks.
- Self-profiling can only be switched on with an environment variable and covers CPU only, and its
  timeline undercounts (see [Self-profiling](#self-profiling)).
- Diffs compare shares of each side's total, not absolute values.
