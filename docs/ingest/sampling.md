# Sampling and ingestion control

Busy services start more traces than anyone reads. With sampling, Opsvorn stores a share of them and still counts every request:

- **Central rates.** Rules under **APM → Ingestion control** give each service and environment a fixed rate, or a target number of traces per second. Opsvorn serves these rates to Datadog tracers, Opsvorn SDKs and Jaeger remote samplers, so you can turn a noisy service down without redeploying it.
- **Full counts.** Each stored span carries a weight: the number of spans it stands for. Request, error and latency figures add up the weights, so a service sampled at 10% still shows its full request rate.
- **Visible results.** For each service and environment, the Ingestion control page shows the spans that arrive, the spans that are stored and the traffic they stand for, and what set the rate.

Sampling happens at the head of a trace. The service that starts a trace decides whether to record it, and the services downstream follow that decision, so every stored trace is complete.

## Set up

### 1. Choose rates

Open **APM → Ingestion control** and go to the **Sampling rules** tab. Admins can change rates; other roles can see them.

**New rule** sets the rate of the services it matches:

| Field | Meaning |
|---|---|
| **Service** | A name, or a glob with `*` and `?`, such as `checkout-*`. `*` matches every service. Names are case-sensitive. |
| **Environment** | A name or a glob. `*`, the default, matches every environment, including spans without one. |
| **Operation** | Optional, for fixed rates. The exact name of a root span, such as `GET /healthz`. The rule then applies only to traces that start with that operation. |
| **Sampling** | **Fixed rate**: a share of traces, from 0% to 100%. **Adaptive target**: a number of traces per second to keep for each matching service and environment. Opsvorn lowers the rate as traffic grows. |
| **Priority** | Breaks ties between equally specific rules. The lower number wins. |
| **Status** | A disabled rule is kept but not applied. |

While you edit, the **Preview** lists the services with traffic in the last day that the rule would apply to, with their traces per second and their rate before and after saving. Services that a more specific rule decides are counted as **Overridden**. **Kept traces** estimates the traces per second stored before and after saving.

The **Default target** card in the same tab sets an adaptive target for every service and environment that no rule matches. When it is off, those services keep every trace.

### 2. Let your tracers fetch the rates

| Tracer | How it gets its rates | What to set |
|---|---|---|
| Datadog tracing libraries | `rate_by_service`, in the reply to each trace upload | Nothing beyond [sending traces to Opsvorn](datadog-apm.md#set-up) |
| Opsvorn SDKs | They poll `GET /sampling` on the main port | Nothing: remote sampling is on by default |
| OpenTelemetry Java | The `jaeger_remote` sampler polls the OTLP/gRPC port | `OTEL_TRACES_SAMPLER=parentbased_jaeger_remote` |
| OpenTelemetry Go, and other Jaeger HTTP samplers | They poll `GET /sampling` | A sampling URL that carries an ingest key |
| Other tracers and SDKs | They don't | Their own sampler. Opsvorn reads the rate on each span and weights it (see [Weights](#weights)). |

**Datadog tracing libraries** apply the served rates to new traces that no tracer-side rule matches. `DD_TRACE_SAMPLE_RATE` and `DD_TRACE_SAMPLING_RULES` take precedence, so leave them unset for services that Opsvorn should control. Tracers behind a Datadog Agent get the Agent's rates instead.

**Opsvorn SDKs** poll `GET {OPSVORN_ENDPOINT}/sampling?service=<name>` with their ingest key, as often as the reply's `Cache-Control` allows. The Python SDK also sends its environment. For the Node.js SDK, Opsvorn infers it (see [Serving rates to clients](#serving-rates-to-clients)). A served rate takes precedence over `OPSVORN_SAMPLE_RATE`. While no rule or adaptive target applies, the SDKs use `OPSVORN_SAMPLE_RATE`. Set `OPSVORN_REMOTE_SAMPLING=false` to stop polling.

**OpenTelemetry Java.** Add the `io.opentelemetry:opentelemetry-sdk-extension-jaeger-remote-sampler` module and point the sampler at the [OTLP/gRPC listener](otlp-grpc.md):

```sh
export OTEL_TRACES_SAMPLER="parentbased_jaeger_remote"
export OTEL_TRACES_SAMPLER_ARG="endpoint=http://opsvorn.example.com:4317,pollingIntervalMs=30000,initialSamplingRate=1"
```

The sampler sends no credentials. Beyond loopback, set `OPSVORN_OTLP_GRPC_KEY` for it (see [Authentication](otlp-grpc.md#authentication)). It doesn't record the rate it applies, so Opsvorn can't weight its spans (see [Limitations](#limitations)).

**OpenTelemetry Go.** Use the `go.opentelemetry.io/contrib/samplers/jaegerremote` sampler. It can't send headers, so put an ingest key in the URL's path:

```go
import (
	"time"

	"go.opentelemetry.io/contrib/samplers/jaegerremote"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

sampler := jaegerremote.New("checkout", // the service.name of this service
	jaegerremote.WithSamplingServerURL("https://opsvorn.example.com/datadog/<OPSVORN_INGEST_KEY>/sampling"),
	jaegerremote.WithSamplingRefreshInterval(time.Minute),
	jaegerremote.WithInitialSampler(sdktrace.TraceIDRatioBased(1)),
)
tracerProvider := sdktrace.NewTracerProvider(
	sdktrace.WithSampler(sdktrace.ParentBased(sampler)),
	// your exporter, resource and other options
)
```

- From `jaegerremote` v0.39.0, a query works too: `https://opsvorn.example.com/sampling?api_key=<OPSVORN_INGEST_KEY>`. Earlier versions append `?service=` to the URL, which corrupts the key.
- The sampler also reads `OTEL_TRACES_SAMPLER_ARG`, such as `endpoint=https://opsvorn.example.com/datadog/<OPSVORN_INGEST_KEY>/sampling,pollingIntervalMs=30000,initialSamplingRate=1`. Options in code take precedence. There, only the path form works, because `=` separates the arguments.
- Without `WithInitialSampler`, the sampler keeps 0.1% of traces until its first poll succeeds.
- Leave the sampler's attributes on, without `WithAttributesDisabled`. Opsvorn reads the applied rate from `jaeger.sampler.type` and `jaeger.sampler.param`. With `WithProbabilitySampling(true)`, Opsvorn reads it from the `ot` entry of the `tracestate` instead.

**Older Jaeger clients.** When the client takes a full sampling URL, use the path form above. When it takes only a host and port, point it at the [APM agent port](datadog-apm.md#authentication), whose clients send no credentials.

### 3. Check the result

Open the **Services** tab of **APM → Ingestion control**. For each service and environment:

- **Effective rate** is the share of spans stored. Within a minute or two of a change, it should match **Configured**.
- **Mechanism** shows where Opsvorn read the rates from. `None (all spans)` next to an effective rate of 100% means the spans arrived without a rate. Either the tracer doesn't fetch Opsvorn's rates, or it doesn't record the rate it applies.
- When you lower a rate, **Estimated total** stays level, while **Ingested spans** and **Bytes/day** fall.

Select a row to see why its rate is what it is, and to edit its rule or add one.

## Reference

### Weights

Each span that Opsvorn stores has a weight: the number of spans it stands for. A span kept with probability p weighs 1 / p, rounded to a whole number from 1 to 10,000. Opsvorn reads p from the first of these sources it finds:

| Mechanism | Read from |
|---|---|
| Opsvorn SDK | The `opsvorn.sample_rate` attribute |
| OTel tracestate | The `ot` entry of the W3C `tracestate`, as OpenTelemetry probability samplers write it. With `th:<T>` (1 to 14 hex digits), p is (2⁵⁶ − T) / 2⁵⁶. With the older `p:<n>`, p is 2⁻ⁿ. |
| Jaeger sampler | `sampler.type=probabilistic` with `sampler.param`, as Jaeger clients tag the root span, or `jaeger.sampler.type` with `jaeger.sampler.param`, as OpenTelemetry Go's `jaegerremote` does |
| Datadog sampling | `_sample_rate` × `_dd1.sr.rapre` on the root span. Spans that a Datadog Agent forwards also carry the rate that kept them (see [Datadog APM](datadog-apm.md#sampling-and-weights)). |
| None (all spans) | No sampling information. The span weighs 1. |

- A span's own rate wins. Otherwise the span takes its trace's rate: the root span's when the root arrives in the same batch, or else that of the first span of the trace in the batch that has one.
- A span that arrives without its root, and without a rate of its own, weighs 1.
- Rates outside (0, 1] are ignored.

### What weights change

| Figure | Weighted |
|---|---|
| APM requests, errors, error rates and throughput | Yes |
| APM latency: averages and percentiles | Yes |
| APM latency: minimum and maximum | No, taken over the stored spans |
| The service map's request and error counts | Yes |
| Error tracking counts | Yes |
| Span queries: counts, error rates and averages | Yes |
| Span queries: minimum, maximum and percentiles | No, taken over the stored spans |
| Monitors | As the figures they read |
| Trace explorer | Shows the stored traces |

Datadog tracers send every trace, including the ones their sampler drops. Opsvorn counts them all and stores only the kept ones, so their counts are exact rather than estimated, and the rates served to them decide only what is stored (see [Datadog APM](datadog-apm.md#sampling-and-weights)).

Integrations that build spans in code can set a span's `weight`, or count a span without storing it (see [APM](../telemetry/apm.md#sampling)).

### Rules

| Field | Values |
|---|---|
| `service` | Required. A name, or a glob with `*` and `?`. At most 200 characters, case-sensitive. |
| `env` | `*` (the default) matches every environment, including none. `''` matches only spans without an environment. Otherwise a name or a glob, at most 200 characters. |
| `operation` | `null` (the default), or the exact name of a root span, at most 300 characters. Globs are rejected, since tracers can't match them. Fixed rules only. |
| `mode` | `fixed` with a `sampleRate` from 0 to 1, or `adaptive` with a `targetTps` above 0 and at most 100,000 |
| `priority` | A whole number, 0 by default. The lower number wins among equally specific rules. |
| `enabled` | `true` by default |
| `description` | At most 500 characters |

Opsvorn keeps at most 500 rules. Every change to a rule or to the default target is recorded in the audit log.

### How a rate is chosen

For a service and environment, and for the operation that starts a trace, Opsvorn uses the first of these that applies:

1. **The most specific enabled rule that matches.** Service patterns are compared first, then environments, then operations:
   - An exact name beats a glob, and `*` comes last. Between globs, the one with more literal characters wins. A rule for spans without an environment (`''`) counts as an exact name.
   - When the service and environment patterns are equally specific, a rule that names the operation beats one that doesn't.
   - Ties go to the lowest priority number, then to the oldest rule.

   A fixed rule gives its rate. An adaptive rule gives the rate that Opsvorn computed for the service and environment, or 100% until the first computation.
2. **The default target**, when it is set. Opsvorn uses the rate it computed for the service and environment, or 100% until the first computation.
3. **Otherwise, 100%.** The Services tab shows **Keep all**.

Operation rules reach the clients that poll `GET /sampling` or the gRPC sampling service. `rate_by_service` has no operations, so Datadog tracers apply the service's rate to every operation. For them, use a tracer-side rule (`DD_TRACE_SAMPLING_RULES`).

### Adaptive targets

An adaptive rule, or the default target, aims for a number of stored traces per second rather than a fixed share. The target applies to each matching service and environment: a `billing-*` rule with a target of 1 keeps about one trace per second for every billing service.

- Every 30 seconds, one Opsvorn instance estimates how many traces each service and environment started per second over the last 5 complete minutes. It counts root spans by weight, so traffic that is already sampled counts in full.
- The new rate is the target divided by that estimate, between 0.01% and 100%. A service that starts fewer traces than its target keeps all of them.
- The rate moves gradually: 70% of the way towards a lower rate, and 30% of the way towards a higher one, measured on a log scale. A burst is cut quickly, and a quiet spell doesn't flood storage when traffic returns.
- The first computation runs about 20 seconds after Opsvorn starts. Until a service has a computed rate, it keeps every trace.
- A computed rate is deleted when its target goes away, or after an hour without traffic.

### Serving rates to clients

Opsvorn serves the same rates in three ways:

| Protocol | Where | Clients | Environment | When nothing applies |
|---|---|---|---|---|
| Datadog `rate_by_service` | The replies to trace uploads, on the APM agent port and at `/datadog/<key>` on the main port | Datadog tracing libraries | One entry per service and environment | The `service:,env:` default entry |
| `GET /sampling` | The main port, with an ingest key, and the APM agent port | Opsvorn SDKs and Jaeger HTTP samplers | The `env` parameter, or else the service's busiest environment | `404` |
| `jaeger.api_v2.SamplingManager/GetSamplingStrategy` | The OTLP/gRPC port | Jaeger gRPC samplers, such as OpenTelemetry Java's | The service's busiest environment | 100% |

**`rate_by_service`** has the default rate under `service:,env:`, then an entry for each service and environment whose rate differs from it. It covers up to 5,000 pairs: those with traffic in the last hour, those with an adaptive rate, and those that a rule names exactly. Rates are rounded to 6 decimal places. See [Datadog APM](datadog-apm.md#sampling-and-weights) for the version header.

**`GET /sampling`** takes these parameters:

- `service`: required, at most 200 characters. Without it, the reply is `400` (`'service' parameter must be provided`).
- `env`: optional, at most 200 characters. `env=` with no value means spans without an environment.

On the main port, the request needs an ingest key, found as in the [Datadog intake](datadog-apm.md#authentication): a key header such as `X-Opsvorn-Key`, `Authorization: Bearer <key>`, a query parameter such as `api_key`, or the path, as in `/datadog/<key>/sampling`. A missing key gets `401`, and a wrong or revoked one gets `401` or `403`. On the APM agent port, clients send no key, as for traces.

The reply is Jaeger's `SamplingStrategyResponse` as JSON:

```json
{
  "strategyType": "PROBABILISTIC",
  "probabilisticSampling": { "samplingRate": 0.1 },
  "operationSampling": {
    "defaultSamplingProbability": 0.1,
    "defaultLowerBoundTracesPerSecond": 0,
    "perOperationStrategies": [
      { "operation": "GET /healthz", "probabilisticSampling": { "samplingRate": 0.01 } }
    ],
    "defaultUpperBoundTracesPerSecond": 0
  }
}
```

- `perOperationStrategies` lists the fixed rules that name an exact operation and decide it.
- Replies carry `Cache-Control: private, max-age=30` and an `ETag`. A request with a matching `If-None-Match` gets `304`.
- While no rule, adaptive target or operation rule applies to the service, the reply is `404`, with `{"error": "No sampling rule or adaptive target applies to service \"checkout\" in environment \"production\": keep the local sampling settings"}`. Opsvorn SDKs then use their own sample rate.

**`GetSamplingStrategy`** returns the same strategy as protobuf. It always answers, with 100% when nothing applies. Loopback clients need no key. Other clients need one (see [OTLP over gRPC](otlp-grpc.md#authentication)).

**Environments.** Jaeger samplers send only the service name. When a request names no environment, Opsvorn uses the service's busiest environment over the last hour, by estimated spans. Without traffic, it uses the environment of the service's busiest adaptive rate, or else no environment. So a service that Jaeger samplers sample in several environments gets its busiest environment's rate in all of them. When the environments need different rates, add the environment to the sampling URL, as in `https://opsvorn.example.com/datadog/<OPSVORN_INGEST_KEY>/sampling?env=staging` (OpenTelemetry Go's `jaegerremote` v0.39.0 or later), or give them different service names.

**Propagation.** A change made in the app applies at once on the Opsvorn instance that saved it, and within 10 seconds on the others. Clients pick it up at their next contact:

- Datadog tracers, with their next trace upload, usually within seconds
- Opsvorn SDKs, every 30 to 60 seconds
- Jaeger samplers, at their own polling interval, 60 seconds by default for OpenTelemetry Java and Go

If the database can't be reached, Opsvorn keeps serving the last rates it loaded and retries every 2 seconds.

**Removing a rule.** Jaeger samplers keep their last strategy when a poll fails or gets `404`. After you delete the only rule for a service that an HTTP Jaeger sampler polls, the sampler keeps the old rate. To return such a service to 100%, set its rule to 100% rather than deleting it.

### The Ingestion control page

**APM → Ingestion control** (`/apm/ingestion`) covers the last hour by default. Pick another time range at the top, up to 31 days. The figures at the top cover every service:

| Figure | Meaning |
|---|---|
| Ingested spans | Spans received per second, and how many of them were stored |
| Estimated before sampling | Spans per second that the services emitted: the sum of the weights |
| Effective rate | Stored spans as a share of the estimate |
| Ingested volume | Bytes per day received, at the time range's rate |

The **Services** tab has a row for each service and environment:

| Column | Meaning |
|---|---|
| Service | The service, with its environment below |
| Ingested spans | Spans received per second, and how many were stored when that is fewer |
| Estimated total | Spans and traces per second before sampling |
| Effective rate | The share of spans stored, and what applied it (see below) |
| Configured | The rate Opsvorn serves, and where it comes from: a rule number, `Default` for the default target, or `Keep all` |
| Mechanism | Where Opsvorn read the rates from (see [Weights](#weights)) |
| Bytes/day | Data received, at the time range's rate |
| Trend | Estimated spans per second over the time range |

The effective rate is labelled with its source:

- **Rule** or **Adaptive**: the effective rate is within a factor of 1.25 of the configured one, so the tracers apply what Opsvorn serves.
- **Client**: below 99.5%, but not near the configured rate. The tracer samples at a rate of its own.
- **Keep all**: 99.5% or more, while no rule or target sets that rate. The spans arrive unsampled, or without their rate.

The **Sampling rules** tab lists the rules in the order Opsvorn checks them. **Applies to** counts the services with traffic in the time range whose rate the rule decides. The tab also has the **Default target** card. The **How sampling works** tab explains the same ideas as this document.

### REST API

All routes are under `/api/v1`. Reads need the viewer role, and changes need the admin role.

| Route | Role | Behaviour |
|---|---|---|
| `GET /sampling/rules` | viewer | The rules, in the order Opsvorn checks them |
| `GET /sampling/rules/:id` | viewer | One rule |
| `POST /sampling/rules` | admin | Creates a rule. `service` and `mode` are required. Beyond 500 rules, the reply is `409`. |
| `PATCH /sampling/rules/:id` | admin | Changes the fields given. Switching `mode` clears the other mode's value. |
| `DELETE /sampling/rules/:id` | admin | Deletes a rule and its adaptive rates |
| `POST /sampling/rules/preview` | viewer | Takes a rule, plus the `id` of the rule it edits, if any. Checks the services and environments with traffic in the last day, and those that rules name, and returns up to 500 that the rule matches or that the edited rule decides now. Each row has `tracesPerSec` over the last hour, `matches`, the `current` and `next` rates, and `shadowedBy`: the rule that takes precedence where the rule matches. `considered` counts the pairs checked. Adaptive rates are projected from the last hour's traffic. |
| `GET /sampling/settings` | viewer | `{"defaultTargetTps", "updatedAt", "updatedByName"}` |
| `PUT /sampling/settings` | admin | `{"defaultTargetTps": 5}` sets the default target. `null` turns it off. |
| `GET /sampling/overview` | viewer | The Services tab's figures for each service and environment, at most 1,000 rows, plus `totals` and `defaultTargetTps`. `from` and `to` are in milliseconds since the epoch. The default is the last hour, and at most 31 days are covered. |

Invalid rules get `400` with the reason, such as `Operation must be an exact span name: tracers cannot match * or ? patterns`.

```sh
curl -X POST https://opsvorn.example.com/api/v1/sampling/rules \
  -H "Authorization: Bearer <OPSVORN_API_KEY>" -H "content-type: application/json" \
  -d '{"service":"checkout","env":"production","mode":"fixed","sampleRate":0.1,"description":"Busy and repetitive"}'
```

### Statistics and retention

Opsvorn counts each service, environment and mechanism per minute: spans received, stored and estimated, root spans (traces) received, stored and estimated, and bytes. Each instance adds its counts to the database every 10 seconds. The counts are kept for 30 days. The Ingestion control page and the adaptive targets read them. APM figures come from the spans themselves.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| A rule sets a lower rate, but the service shows 100% **Keep all** and the mechanism `None (all spans)` | The tracer doesn't fetch Opsvorn's rates, hasn't polled since the change, or applies the rate without recording it, as OpenTelemetry Java's `jaeger_remote` does (see [Limitations](#limitations)). Check the tracer's sampling settings. |
| The effective rate shows **Client** | The tracer samples at its own rate: `DD_TRACE_SAMPLE_RATE` or `DD_TRACE_SAMPLING_RULES`, a Datadog Agent's rates, `OPSVORN_SAMPLE_RATE` with remote sampling off, or a sampler that doesn't poll Opsvorn. Remove the local setting, or keep it: Opsvorn still weights the spans. |
| Datadog tracers ignore an operation rule | `rate_by_service` has no operations. Use `DD_TRACE_SAMPLING_RULES` for that operation. |
| `GET /sampling` answers `401` | The client sends no key. Put the key in the URL's path or query, or poll the APM agent port. |
| OpenTelemetry Go keeps 0.1% of traces | Its polls fail, so it keeps its initial sampler. Check the URL and the key, and set `WithInitialSampler`. To see the errors, pass a logger with `jaegerremote.WithLogger`: failed polls log `failed to fetch sampling strategy`. |
| OpenTelemetry Go's polls get `401` or `403` with `?api_key=` in the URL | `jaegerremote` before v0.39.0 appends `?service=` to the URL, which corrupts the key. Use the path form, `/datadog/<key>/sampling`, or upgrade. |
| A service sampled by an HTTP Jaeger sampler keeps an old rate after its rule was deleted | The sampler keeps its last strategy when Opsvorn answers `404`. Set the rule to 100% instead of deleting it. |
| A Jaeger-sampled service gets another environment's rate | Jaeger samplers don't send an environment, so Opsvorn serves the service's busiest environment. Add `?env=<env>` to the sampling URL where the sampler keeps it (OpenTelemetry Go's `jaegerremote` v0.39.0 or later), or give the environments the same rate or different service names. |
| An adaptive service keeps more traces than its target | Its sampler doesn't record its rate, so Opsvorn underestimates its traffic (see [Limitations](#limitations)). Use a fixed rate for it. A glob rule's target also applies to each matching service separately. |

### Limitations

- **Samplers that don't record their rate.** OpenTelemetry Java's `jaeger_remote` sampler applies Opsvorn's rates without recording them on its spans, so Opsvorn can't weight them. For those services, request counts cover only the stored traces. Adaptive targets overshoot: a service that starts T traces per second under a target of t keeps about √(t × T) per second instead of t. Use fixed rates for these services, and read their counts as samples.
- **Operations.** Only exact operation names are supported, and Datadog tracers don't receive operation rates.
- **Span-query statistics.** The minimum, maximum and percentiles in span queries are taken over the stored spans, so they aren't weighted.
- **Environments.** Jaeger samplers don't send their environment (see [Serving rates to clients](#serving-rates-to-clients)).
- **Strategies.** Opsvorn serves probabilistic strategies only. Adaptive targets take the place of Jaeger's rate-limiting strategies.
- **Zipkin.** Spans sent in the Zipkin format carry no sampling rate, so they weigh 1.

### What was tested

- **Tested against Opsvorn:**
  - dd-trace-js 5.139.0 and ddtrace 4.17.3 (Python), live and from recorded payloads (see [Datadog APM](datadog-apm.md#what-was-tested))
  - HTTP and gRPC clients in the automated tests for `GET /sampling` and `GetSamplingStrategy`: rules, operation rules, adaptive rates, environments, ETags and keys
  - automated tests for every weight source, rule resolution, adaptive rates, `rate_by_service`, the REST API, the preview and the overview, including 100 requests stored at 10% and counted as 1,000 in APM
- **Not run against Opsvorn (reviewed from their source):** OpenTelemetry Java's `jaeger_remote`, OpenTelemetry Go's `jaegerremote` v0.39.0 and the Opsvorn SDKs' remote sampling. The dev script below polls the way they do.

## Try it locally

```sh
pnpm build
PORT=4004 pnpm --filter @opsvorn/server exec tsx scripts/dev-wire.ts
```

Run `pnpm build` once, so the server can serve the web UI. The script starts Opsvorn in memory, sets up sampling, and sends traffic from six services, each sampled the way its client samples:

| Service | Client | Rate |
|---|---|---|
| `storefront-api` | dd-trace-js, on the APM agent port | Rule: 25% in `prod`. A disabled rule would keep 100% in `staging`. |
| `billing-worker` | ddtrace (Python), at `/datadog/<key>` | Rule: an adaptive target of 1 trace/s for `billing-*` |
| `ledger-svc` | dd-trace-go behind a Datadog Agent | The Agent's own rates |
| `inventory-svc` | OpenTelemetry Go, polling `GET /sampling` | Rules: 10%, and 1% for `GET /healthz` |
| `search-indexer` | OpenTelemetry Java, polling `GetSamplingStrategy` | The default target of 2 traces/s. Unlike the stock `jaeger_remote` sampler, the script records the rate in `tracestate`, so its spans are weighted. |
| `email-sender` | OpenTelemetry Python | No sampling |

Sign in as `dev@example.com` / `opsvorn-dev-pass` and open **APM → Ingestion control**. The script loads an hour of history first, then sends live traffic every 5 seconds. Nothing is written to disk.
