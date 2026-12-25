# InfluxDB line protocol (Telegraf)

Opsvorn accepts InfluxDB line protocol on the InfluxDB v2 write API (`/api/v2/write`) and the v1 write API (`/write`). Telegraf, the InfluxDB client libraries and anything else that writes to InfluxDB can send metrics to Opsvorn without changes. Each numeric field becomes an Opsvorn gauge, and the line's tags become metric tags.

## Set up

1. Create an ingest key under **Data sources → Ingest keys**.
2. Point the InfluxDB output at your Opsvorn URL and use the key as the token or password. The organization, bucket and database can be any name.
3. Open **Metrics** and search for the measurement name, e.g. `cpu.usage_user`.

The Telegraf / InfluxDB guide under **Data sources → Get started** fills in these snippets with your URL and key.

**Telegraf** (`influxdb_v2` output):

```toml
[[outputs.influxdb_v2]]
  urls = ["https://opsvorn.example.com"]
  token = "<OPSVORN_INGEST_KEY>"
  organization = "opsvorn"
  bucket = "telegraf"

[[inputs.cpu]]
  percpu = false
[[inputs.mem]]
[[inputs.disk]]
  ignore_fs = ["tmpfs", "devtmpfs", "overlay"]
```

**Telegraf** (InfluxDB 1.x output, for older configurations):

```toml
[[outputs.influxdb]]
  urls = ["https://opsvorn.example.com"]
  database = "telegraf"
  username = "opsvorn"
  password = "<OPSVORN_INGEST_KEY>"
  skip_database_creation = true
```

**curl:**

```sh
curl -X POST "https://opsvorn.example.com/api/v2/write?bucket=demo&precision=s" \
  -H "Authorization: Token <OPSVORN_INGEST_KEY>" \
  --data-binary "checkout,host=web-1,region=eu-west orders=3i,latency_ms=42.5 $(date +%s)"
```

**Node.js** (`@influxdata/influxdb-client`; the other client libraries work the same way):

```js
import { InfluxDB, Point } from '@influxdata/influxdb-client';

const write = new InfluxDB({ url: 'https://opsvorn.example.com', token: '<OPSVORN_INGEST_KEY>' }).getWriteApi('opsvorn', 'app', 'ms');
write.writePoint(new Point('checkout').tag('region', 'eu-west').intField('orders', 3).floatField('latency_ms', 42.5));
await write.close();
```

## Reference

### Endpoints

Every endpoint is served at the root of the Opsvorn URL and again under `/influxdb`, for proxies that route by path prefix. For example, `/influxdb/api/v2/write` works the same as `/api/v2/write`.

| Method and path | Purpose |
|---|---|
| `POST /api/v2/write?bucket=&org=&precision=` | v2 write. `precision` is `ns` (default), `us`, `ms` or `s`. |
| `POST /write?db=&precision=` | v1 write. `precision` is `n` (default), `u`, `ms`, `s`, `m` or `h`. |
| `GET /ping` | Returns 204 with `X-Influxdb-Version`. With `?verbose=true` it returns 200 and the version. Needs no key. |
| `GET` or `POST /query` | Returns an empty result, so v1 clients that run `CREATE DATABASE` at startup succeed. Nothing is queried. |
| `GET /influxdb/health` | InfluxDB 2.x health response. Needs no key. |

Bodies may be gzip-compressed (`Content-Encoding: gzip`). Telegraf compresses them by default.

### Authentication

Send the ingest key in any of these ways:

- `Authorization: Token <key>` (v2)
- `Authorization: Bearer <key>`
- `Authorization: Basic`, with any user name and the key as the password (v1)
- the `?u=<user>&p=<key>` query parameters (v1)

### Line mapping

The line protocol format is `measurement[,tag=value...] field=value[,field=value...] [timestamp]`. Opsvorn follows InfluxDB 1.x and 2.x escaping: backslashes before commas, spaces and `=` signs, and double-quoted string fields.

| Line part | Opsvorn |
|---|---|
| measurement and field | A gauge named `<measurement>.<field>`, e.g. `cpu,cpu=cpu-total usage_user=3.2` → `cpu.usage_user`. A field named `value` gives just `<measurement>`. |
| float, integer (`3i`) and unsigned (`3u`) fields | The gauge value |
| boolean fields (`t`, `T`, `true`, `True`, `TRUE` and the `f` forms) | `1` or `0` |
| string fields (`"…"`) | Not stored. They are counted in the `X-Opsvorn-Dropped-String-Fields` response header. |
| tags | Metric tags. The `host` tag also sets the metric's host. |
| `bucket` (v2) or `db` (v1) | The `db` tag. `org` is ignored. |
| timestamp | Read in the request's precision. If missing, the time the line was received. |

Every field is stored as a gauge. Line protocol doesn't say whether a value is a counter, so a Telegraf counter such as `net.bytes_recv` arrives as an ever-growing gauge. Use a rate function on it in queries and monitors.

### Responses

| Case | Status | Body |
|---|---|---|
| Everything stored | 204 | |
| Some lines don't parse | 400 | `partial write: unable to parse '<line>': <reason> … dropped=N`. The valid lines **are** stored, and Telegraf doesn't retry the batch. |
| No line parses | 400 | `unable to parse '<line>': <reason>` (up to 10 reasons) |
| Bad `precision` | 400 | `invalid precision "x" (use ns, us, ms or s)` |
| Bad or missing key | 401 | v2: `unauthorized access`. v1: `authorization failed`, with `WWW-Authenticate: Basic`. |
| Body too large | 413 | |
| Storage saturated | 429 or 503 | `Retry-After: 30` |

v2 errors are `{"code": "invalid", "message": "…"}` with an `X-Platform-Error-Code` header. v1 errors are `{"error": "…"}` with an `X-Influxdb-Error` header.

Parse failure reasons, as in InfluxDB:

- `missing measurement`
- `missing tag key`, `missing tag value`, `invalid tag format`
- `missing fields`, `missing field key`, `missing field value`, `invalid field format`
- `unbalanced quotes`
- `bad timestamp`

### Limits

- Request bodies are limited to 16 MB compressed (`OPSVORN_INTAKE_MAX_BODY_MB`) and 64 MB after gzip decompression (`OPSVORN_INTAKE_MAX_DECOMPRESSED_MB`).
- Telegraf's default `metric_batch_size` of 1,000 is far below these limits.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `401 unauthorized access` | The token isn't a valid ingest key. For v1 outputs, put the key in `password`. |
| Telegraf logs `partial write … dropped=N` | Some lines are malformed, usually an unescaped space or comma in a tag value. The other lines were stored. |
| A string field is missing | String fields aren't stored. Send the value as a tag, or as a log through another intake. |
| Points land at the wrong time | `precision` doesn't match the timestamps. For example, a curl command sends seconds without `precision=s`. |

### Measured throughput

20 requests of 1,000 lines, each with 3 fields, to `/api/v2/write`: **61,358 points/s** (2.3 MB/s), measured end to end into the metric store.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while about 30 other build agents were running (load average 40 to 54). Treat the figure as a lower bound.

### What was tested

**Tested against Opsvorn:**

- writes captured from the official `@influxdata/influxdb-client` (v2 API), gzip included
- the v1 API with `?u=&p=` and basic credentials
- InfluxDB's escaping rules, every field type and every precision
- pings, health checks, the `CREATE DATABASE` query, and both error formats

**Not run against Opsvorn (expected to work):**

- the Telegraf configurations, which follow Telegraf's documentation
- the exact wording of InfluxDB's partial-write error
- Telegraf dropping, rather than retrying, a batch on a `partial write` error

## Try it locally

`PORT=4005 pnpm --filter @opsvorn/server exec tsx scripts/dev-shippers.ts` simulates Telegraf on several hosts, sending gzipped `cpu`, `mem`, `disk`, `net` and `postgresql` metrics to `/api/v2/write`. The simulated database host comes under memory pressure during the incident.

Sign in as `dev@example.com` / `opsvorn-dev-pass`.
