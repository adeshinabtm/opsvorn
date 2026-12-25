# Platform log drains: Heroku, Vercel, Netlify and Cloudflare

Hosting platforms can push their logs to an HTTPS URL. Opsvorn gives each drain its own URL and turns what arrives into three things:

- **logs**, with HTTP fields parsed and the service, environment and version set
- **request metrics** derived from the request logs: requests by status class, latency, bytes, errors and cache status
- **change events** for deploys, releases and config changes, which appear next to the metrics they affect

Each drain URL contains a secret token, so the platform needs no ingest key. Where a platform signs its deliveries, Opsvorn checks the signature as well.

## Set up

1. Open **Data sources → Cloud** and pick the platform.
2. Click **Create drain URL** (**Add drain** once the platform has one). Give the drain a name, and optionally a service, an environment and tags.
3. Copy the drain URL. It is shown only once. If you lose it, rotate it from the drain's menu; the old URL stops working.
4. Follow the platform's steps below. The drain's page shows the same steps with your URL filled in.
5. Check the delivery. The drain's status changes from **pending** to **active**, and deliveries that Opsvorn refused are listed with the reason. Logs appear in **Logs** under `source:<platform>`, e.g. `source:heroku`.

Drain URLs look like `https://opsvorn.example.com/drains/<platform>/vgd_…`. Platforms only deliver to HTTPS URLs that are reachable from the internet.

### Heroku

Logplex sends router, dyno, release and app logs as soon as the drain exists:

```sh
heroku drains:add "https://opsvorn.example.com/drains/heroku/vgd_…" -a <your-app>
```

Optionally, turn on dyno metrics. Memory, swap and load averages then arrive as log lines every 20 seconds and become `heroku.dyno.*` metrics. Heroku Postgres and Redis metrics in the same stream become `heroku.postgres.*` and `heroku.redis.*`.

```sh
heroku labs:enable log-runtime-metrics -a <your-app>
heroku restart -a <your-app>
```

Optionally, add an app webhook for builds and releases. Release log lines already become change events. The webhook adds failed builds and releases, with the person who triggered them.

```sh
heroku webhooks:add -i api:release,api:build -l notify \
  -u "https://opsvorn.example.com/drains/heroku/vgd_…/webhook" -a <your-app>
```

Heroku prints a signing secret when it creates the webhook. Save it as the drain's **Webhook secret** so that every delivery is verified.

`heroku drains -a <your-app>` lists the drain.

### Vercel

1. **Save the verification token.** In Vercel, open **Team Settings → Drains → Add Drain** and choose **Logs**. Pick the projects, the sources (functions, edge, static, build, firewall) and the environments, then choose **Custom endpoint**. Vercel shows an `x-vercel-verify` value. Save it on the drain as the **Verification token** before you continue. Opsvorn returns it on every response, which is how Vercel checks the endpoint.
2. **Point the drain at Opsvorn.** Paste the drain URL as the endpoint and choose **JSON** or **NDJSON**. Save the drain's **Signature Verification Secret** in Opsvorn as the **Signature verification secret**, so that every delivery is checked against `x-vercel-signature`.
3. **Send deployments as change events (optional).** Under **Team Settings → Webhooks**, create a webhook for `deployment.created`, `deployment.succeeded`, `deployment.error`, `deployment.canceled` and `deployment.promoted`. Its URL is the drain URL followed by `/webhook`. Save the webhook's secret as the drain's **Webhook secret**. Without one, Opsvorn checks webhooks with the signature verification secret.
4. **Add a trace drain (optional).** Trace drains send OpenTelemetry. They go to Opsvorn's OTLP endpoint (`/v1/traces`) with an ingest key, not to the drain URL. Add a drain with the **Traces** data type, that endpoint, and the custom header `Authorization: Bearer <OPSVORN_INGEST_KEY>`.

### Netlify

1. **Add a log drain.** In Netlify, open **Site configuration → Logs & metrics → Log drains**, select **Enable a log drain** and choose **General HTTP endpoint**. Use the drain URL as the endpoint.
2. **Pick the log types.** Choose **JSON** or **NDJSON**, and select traffic, function, edge function, deploy and WAF logs. Traffic logs drive the request metrics, and function logs add durations and errors per function. Log drains are available on Netlify Enterprise plans.
3. **Send deploys as change events (optional).** Under **Project configuration → Notifications → Deploy notifications**, add an **HTTP POST request** for *Deploy started*, *Deploy succeeded* and *Deploy failed*. Its URL is the drain URL followed by `/webhook`. Set a JWS secret, and save the same value on the drain as the **JWS secret**.

### Cloudflare

Cloudflare Logpush sends gzipped NDJSON. Create one Logpush job per dataset; they can all use the same drain URL, because Opsvorn detects the dataset from the records.

| Dataset | Scope | Becomes |
|---|---|---|
| `http_requests` | zone | Request logs and edge metrics |
| `firewall_events` | zone | Security events |
| `workers_trace_events` | account | Worker invocations, with their `console` logs and exceptions |
| `dns_logs` | zone | DNS query logs and counts |

Create the job with an API token that has the **Logs Write** permission. In the dashboard, the same job is created from the zone's or account's **Logpush** page (**Create a Logpush job → HTTP destination**).

```sh
curl -X POST "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/logpush/jobs" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "opsvorn-http-requests",
    "dataset": "http_requests",
    "destination_conf": "https://opsvorn.example.com/drains/cloudflare/vgd_…",
    "output_options": {
      "output_type": "ndjson",
      "timestamp_format": "rfc3339",
      "field_names": ["EdgeStartTimestamp", "EdgeEndTimestamp", "ZoneName", "ClientRequestHost", "ClientRequestMethod",
        "ClientRequestURI", "EdgeResponseStatus", "EdgeResponseBytes", "EdgeTimeToFirstByteMs", "OriginResponseDurationMs",
        "CacheCacheStatus", "ClientIP", "ClientCountry", "ClientRequestUserAgent", "ClientRequestReferer", "RayID"]
    },
    "enabled": true
  }'
```

The Cloudflare page under **Data sources → Cloud** generates this command for each dataset, with a field list that covers what Opsvorn maps. Workers jobs use `accounts/$ACCOUNT_ID`.

- **Workers** are only included once Logpush is enabled on each script. Add `logpush = true` to the script's `wrangler.toml` and deploy it.
- **Authorization header (optional).** Append `?header_Authorization=<value>` (URL-encoded) to `destination_conf` so that Logpush sends the header, and save the same value as the drain's **Authorization header**.
- **Workers traces over OTLP (optional).** Workers observability can also export spans and logs as OpenTelemetry. In **Workers & Pages → Observability → Destinations**, add two OTLP destinations, one for Opsvorn's `/v1/traces` and one for `/v1/logs`, with the header `Authorization: Bearer <OPSVORN_INGEST_KEY>`. Then reference them from the Worker:

```toml
[observability.traces]
enabled = true
destinations = ["opsvorn-traces"]

[observability.logs]
enabled = true
destinations = ["opsvorn-logs"]
```

## Reference

### Drain URLs

| Method and path | Purpose |
|---|---|
| `POST /drains/<platform>/<token>` | Log deliveries. `<platform>` is `heroku`, `vercel`, `netlify` or `cloudflare`. |
| `POST /drains/<platform>/<token>/webhook` | Deploy and release webhooks (Heroku, Vercel and Netlify) |
| `POST /drains/cloudflare/<token>/<dataset>` | Optional. Fixes the Cloudflare dataset instead of detecting it: `http_requests`, `firewall_events`, `workers_trace_events` or `dns_logs`. |
| `GET` on any drain path | Returns `{"status": "ok"}`, for platforms that check an endpoint before saving it |

- Bodies can be gzip-compressed. An empty `POST` returns 200 with `{"status": "ok"}`, because platforms test new endpoints that way.
- A disabled drain answers 202 `{"status": "disabled"}` and stores nothing.
- A delivery answers 200 with what it stored: `{"logs": 120, "metrics": 14, "changes": 1, "rejected": 0}`. When records are rejected, `errors` lists the first reasons.

Query parameters on the drain URL override the drain's settings for that delivery:

- `?service=checkout` sets the service.
- `?env=staging` sets the environment.
- `?tags=team:web,tier:1` adds tags to the logs and metrics.

These let one drain serve several apps, e.g. two Heroku apps that add the same URL with a different `service`.

### Authentication and signatures

The token in the URL identifies the drain. These optional secrets add checks:

| Platform | Secret | Check |
|---|---|---|
| all | **Authorization header** (`authorization`) | The request's `Authorization` header must equal it. `Bearer <secret>`, `Token <secret>` and Basic credentials with the secret as the password, or as `user:password`, also match. |
| Heroku | **Webhook secret** (`webhookSecret`) | `Heroku-Webhook-Hmac-SHA256` on `/webhook`: the base64 HMAC-SHA256 of the body |
| Vercel | **Signature verification secret** (`signingSecret`) | `x-vercel-signature` on log deliveries: the hex HMAC-SHA1 of the body |
| Vercel | **Verification token** (`verifyToken`) | Not a check: Opsvorn returns it as `x-vercel-verify` on every response |
| Vercel | **Webhook secret** (`webhookSecret`) | `x-vercel-signature` on `/webhook`. Without it, the signature verification secret is used. |
| Netlify | **JWS secret** (`jwsSecret`) | `X-Webhook-Signature` on `/webhook`: an HS256 JWS issued by `netlify` whose `sha256` claim matches the body |

Secrets are stored encrypted and never returned; the API lists only the names of the secrets that are set.

To put a Basic `Authorization` header into a drain URL, use `https://user:password@opsvorn.example.com/drains/…` and save `user:password` as the Authorization header.

### Errors

| Status | `code` | Meaning |
|---|---|---|
| 400 | `invalid_payload`, `invalid_request` | A webhook body isn't valid, or a compressed body is corrupt |
| 401 | `unauthorized` | The drain has an Authorization header secret and the request didn't match it |
| 403 | `invalid_signature` | A platform signature is missing or wrong |
| 404 | `unknown_platform`, `unknown_drain`, `unsupported_kind` | The URL is wrong, or the token was rotated or the drain deleted |
| 413 | `too_large` | The body is over 16 MB, or over 64 MB after decompression |
| 415 | `unsupported_media_type` | The `Content-Encoding` isn't supported |
| 429 | `rate_limited` | More than 60 requests a minute from one address with unknown tokens. The response has `Retry-After: 30`. |
| 503 | `unavailable` | Storage is unavailable. The response has `Retry-After: 30`. |

Errors are JSON: `{"error": "…", "code": "…"}`. Refused deliveries are counted on the drain and listed with the reason on its page.

### Management API

Drains are managed under `/api/v1/drains`. Viewers can read them; admins can create, change and delete them.

| Method and path | Purpose |
|---|---|
| `GET /api/v1/drains[?platform=heroku]` | List drains, with status, last delivery, totals and the names of the secrets that are set |
| `GET /api/v1/drains/:id` | One drain |
| `POST /api/v1/drains` | Create a drain. Returns `{drain, token, url}`: the only time the token is shown. |
| `PATCH /api/v1/drains/:id` | Change the name, `enabled`, `config` or `secrets` |
| `POST /api/v1/drains/:id/rotate` | Issue a new token. The old URL stops working at once. |
| `DELETE /api/v1/drains/:id` | Delete the drain |

```json
{
  "platform": "vercel",
  "name": "Storefront",
  "config": { "service": "storefront", "env": null, "derivedMetrics": true, "tags": { "team": "web" } },
  "secrets": { "signingSecret": "…", "verifyToken": "…" }
}
```

- **`config.service`** (up to 100 characters): defaults to the platform's project, app or script name, else the drain name.
- **`config.env`** (up to 100 characters): defaults to the platform's environment, e.g. Vercel's `production` or `preview`.
- **`config.derivedMetrics`** (default `true`): `false` stores logs only.
- **`config.tags`**: up to 20 tags, added to the logs and metrics.
- **`secrets`**: in `PATCH`, `null` or `""` removes a secret, and secrets that aren't mentioned are kept.

### Heroku mapping

Logplex delivers octet-counted RFC 5424 frames of up to 64 KiB each. If a delivery holds fewer frames than its `Logplex-Msg-Count` header says, the difference is counted as rejected.

| Heroku line | Opsvorn log |
|---|---|
| router (`heroku[router]`) | `http.method`, `http.url`, `http.host`, `http.status_code`, `http.request_id`, `http.response_bytes`, `network.client.ip`, and `heroku.router.dyno`, `.protocol`, `.connect_ms`, `.service_ms` and `.sock`. Status `error` for `at=error` or 5xx, `warn` for 4xx. |
| H, L and R error codes | `heroku.error.code` and `heroku.error.desc`, status `error` |
| dyno state changes | Crashes are `error`; a non-zero exit status is `warn` |
| app output (`app[web.1]`) | JSON lines are merged into attributes; otherwise the level comes from logfmt `level=` or a `[LEVEL]` prefix |
| every line | `heroku.source` (`app` or `heroku`), `heroku.process` (e.g. `web.1`) and `heroku.dyno_type` (e.g. `web`) |

The service is the drain's service, else the drain name, because Logplex doesn't send the app name.

| Metric | Kind | Tags |
|---|---|---|
| `heroku.router.requests` | count | `status_class`, `dyno`, `method` |
| `heroku.router.service`, `heroku.router.connect` | distribution (ms) | `dyno` |
| `heroku.router.errors` | count | `code`, `dyno` |
| `heroku.router.bytes` | count (bytes) | `dyno` |
| `heroku.dyno.*`, e.g. `heroku.dyno.memory_total`, `heroku.dyno.load_avg_1m` | gauge, with Heroku's units converted | `dyno`, `dyno_type` |
| `heroku.postgres.*`, `heroku.redis.*`, e.g. `heroku.postgres.active_connections` | gauge | `addon`, `database` |
| your own l2met metrics (`count#`, `measure#`, `sample#` in app logs) | count, distribution or gauge | `source` |

Change events:

- A `Release vN created by …` line is paired with the line that caused it (a deploy, rollback or config change) within two minutes. It becomes a deployment or configuration event, with the commit when Heroku logs one.
- `Scaled to …` lines become infrastructure events.
- The `api:release` and `api:build` webhooks add releases and builds, including failed ones, with the person who triggered them.

### Vercel mapping

| Vercel field | Opsvorn log |
|---|---|
| `projectName` (else `projectId`) | service, unless the drain sets one |
| `customEnvironment`, else `environment` | `env`, unless the drain sets one |
| `deploymentId` | the `version` tag |
| `level` | status (`fatal` → `critical`, `warning` → `warn`) |
| `statusCode` | `-1` (the function crashed) → `error`; 5xx → `error`, except for build logs; 4xx without a message → `warn` |
| `traceId`, `spanId` | the log's trace and span, so logs link to traces from the trace drain |
| `proxy.*` | `http.method`, `http.url`, `http.host`, `http.status_code`, `http.useragent`, `http.referer`, `http.response_bytes`, `network.client.ip`, and `vercel.proxy.region`, `.cache`, `.waf_action` and the other proxy fields |
| the other fields | `vercel.*` attributes, e.g. `vercel.source`, `vercel.deployment_id`, `vercel.branch`, `vercel.region`, `vercel.entrypoint` |
| a JSON message | merged into the attributes |

| Metric | Kind | Tags |
|---|---|---|
| `vercel.requests` | count, once per request ID | `status_class`, `method`, `cache`, `source` |
| `vercel.request.duration` | distribution (ms), for requests up to 15 minutes | `source` |
| `vercel.response.bytes` | count (bytes) | `source` |
| `vercel.function.duration` | distribution (ms), from the function's `REPORT` line | `entrypoint` |
| `vercel.errors` | count of error and critical logs | `source` |

Deployment webhooks become change events titled e.g. *Deployment of storefront (production) succeeded*, with the commit SHA, branch, repository, author and deployment URL. A deployment that fails is an error event, and `deployment.promoted` becomes a production promotion. Each event is recorded once, even if Vercel sends it again.

### Netlify mapping

| `log_type` | Opsvorn log |
|---|---|
| `traffic` | `http.*` and `network.client.ip` fields, country, and status from the HTTP status code |
| `functions`, `edge_functions` | `netlify.function.name` and `.type`, with the level as the status; a 5xx response makes it `error` |
| `deploys` | `netlify.deploy_id`, `netlify.deploy_section` and the deploy's messages |
| `waf` | `netlify.waf.*`, `netlify.block_reason` and `netlify.rate_limit.rule_id`; blocked requests are `warn` |

Every log also has `netlify.log_type`, `netlify.site_id`, `netlify.account_id`, `netlify.deploy_id` and `netlify.branch` when Netlify sends them. The service is the drain's service, else the drain name.

| Metric | Kind | Tags |
|---|---|---|
| `netlify.requests` | count | `status_class`, `method` |
| `netlify.request.duration` | distribution (ms) | |
| `netlify.response.bytes` | count (bytes) | |
| `netlify.function.duration` | distribution (ms) | `function` |
| `netlify.errors` | count of 5xx responses and of error-level function logs | `log_type`, `function` |
| `netlify.waf.requests` | count | `action` |

Deploy notifications become change events: started, succeeded and failed, plus Netlify's other deploy states. A failed deploy is an error event and includes Netlify's error message. Each state of a deploy is recorded once.

### Cloudflare mapping

| Dataset | Opsvorn log |
|---|---|
| `http_requests` | Service from `ZoneName`; `http.*`, `network.client.ip` and country; status from `EdgeResponseStatus` (5xx `error`, 4xx `warn`) |
| `firewall_events` | The action, source, rule and request. `block`, `connectionclose` and `drop` actions are `warn`. |
| `workers_trace_events` | Service from `ScriptName` and `version` from `ScriptVersion`. Outcome `exception` is `error`, other outcomes than `ok` are `warn`, and 5xx responses are `error`. Each `console` call in `Logs` becomes its own log, with `cloudflare.console.level`, and each entry in `Exceptions` becomes an error log. |
| `dns_logs` | `dns.question.name`, `dns.question.type` and `dns.response.code`. SERVFAIL is `error` and REFUSED is `warn`. |
| any other dataset | A generic mapping: the timestamp, the message (`Message` or `Description`), the level, and every field as a `cloudflare.<Field>` attribute |

Every log has `cloudflare.dataset`. Fields that Opsvorn doesn't map are kept as `cloudflare.<Field>` attributes.

| Metric | Kind | Tags |
|---|---|---|
| `cloudflare.http.requests` | count | `status_class`, `cache_status`, `host` |
| `cloudflare.http.bytes` | count (bytes) | `host`, `cache_status` |
| `cloudflare.http.edge_ttfb`, `cloudflare.http.origin_time` | distribution (ms) | `host` |
| `cloudflare.firewall.events` | count | `action`, `source`, `host` |
| `cloudflare.workers.invocations` | count | `script`, `outcome`, `event_type` |
| `cloudflare.workers.exceptions` | count | `script` |
| `cloudflare.workers.cpu_time`, `cloudflare.workers.wall_time` | distribution (ms) | `script` |
| `cloudflare.dns.queries` | count | `query_type`, `response_code`, `cached` |

All drain metrics also carry `service`, `env` (when known) and the drain's tags. They are aggregated per 10 seconds within each delivery.

### Limits

- Request bodies are limited to 16 MB as sent (`OPSVORN_INTAKE_MAX_BODY_MB`) and 64 MB after decompression (`OPSVORN_INTAKE_MAX_DECOMPRESSED_MB`).
- Heroku frames longer than 64 KiB are cut to 64 KiB.
- Drain settings: `service` and `env` up to 100 characters each, and up to 20 tags.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The drain stays **pending** | No delivery has arrived. Check that the platform saved the URL, and that Opsvorn is reachable over HTTPS from the internet. |
| `404 unknown_drain` | The URL is incomplete, or the token was rotated. Copy the URL again after rotating, and update the platform. |
| `403 invalid_signature` | The saved secret doesn't match the platform's. Save it again from the platform's settings, or remove it. |
| Vercel won't save the endpoint | Save the `x-vercel-verify` value on the drain **before** saving the endpoint in Vercel |
| No request metrics | `derivedMetrics` is off, or the platform isn't sending request logs (Vercel request logs, Netlify's traffic logs, Cloudflare's `http_requests`) |
| Cloudflare Workers logs are missing | The script needs `logpush = true` in `wrangler.toml`, and the job must be on the account, not the zone |
| Every Heroku log has the drain's name as its service | Logplex doesn't send the app name. Set the drain's service, or add `?service=<app>` to the drain URL. |

### Measured throughput

Measured end to end into the log and metric stores, with derived metrics on:

| Delivery | Throughput |
|---|---|
| Heroku Logplex, 20 deliveries of 1,000 router lines | **1,811 lines/s** (0.4 MB/s) |
| Cloudflare `http_requests`, 20 gzipped NDJSON batches of 1,000 records | **2,814 records/s** |

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while about 30 other build agents were running (load average 40 to 54). Treat the figures as a lower bound.

### What was tested

**Tested against Opsvorn:**

- Logplex frames as Heroku documents them, including router, dyno, runtime-metric, Postgres and release lines
- Heroku app webhooks with their HMAC signature
- Vercel JSON and NDJSON log drains, with `x-vercel-signature`, the verification token and deployment webhooks
- Netlify traffic, function, edge function, deploy and WAF logs, and deploy notifications signed with JWS
- gzipped Cloudflare Logpush batches for all four datasets, and the optional Authorization header
- URL overrides, disabled and rotated drains, and the management API's permissions

**Not run against a live platform (expected to work):** every sample payload is built from the platforms' documentation. The following are assumptions:

- the shapes of Cloudflare Workers events and the content type Logpush sends
- Vercel's verification request, and the trace fields and `REPORT` lines in its logs
- which Netlify logs count toward `netlify.errors`, and the dashboard paths named above
- how Heroku delivers the webhook secret

## Try it locally

```sh
PORT=4005 pnpm --filter @opsvorn/server exec tsx scripts/dev-shippers.ts
```

This creates four drains with realistic traffic and change events, and an incident in the last half hour:

- **Heroku** `shop-api`: router, dyno and Postgres lines, and releases
- **Vercel** `storefront`: function, edge and build logs, and deployments
- **Netlify** `acme-marketing`: traffic, function, WAF and deploy logs
- **Cloudflare** `acme.example`: all four datasets

Sign in as `dev@example.com` / `opsvorn-dev-pass` and open **Data sources → Cloud**.
