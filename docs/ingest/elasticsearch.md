# Elasticsearch bulk API

Opsvorn answers the Elasticsearch bulk API under `/elasticsearch`. Filebeat and the other Beats, Logstash, Fluent Bit, Vector and any other Elasticsearch client can ship logs to Opsvorn: point their Elasticsearch output at it and authenticate with an ingest key. Each document becomes an Opsvorn log, with ECS and other common fields mapped to Opsvorn's log fields.

## Set up

1. Create an ingest key under **Data sources → Ingest keys**.
2. Set the output's URL to `https://opsvorn.example.com/elasticsearch`. Beats and Logstash default to port 9200, so always include the port.
3. Authenticate with the key in one of these ways:
   - as an API key
   - as the password, with any user name
   - as a bearer token
4. Open **Logs** and filter on `source:<dataset or index name>`.

The Elasticsearch guide under **Data sources → Get started** fills in these snippets with your URL and key.

**Filebeat** (`filebeat.yml`):

```yaml
filebeat.inputs:
  - type: filestream
    id: app
    paths: [/var/log/app/*.log]

output.elasticsearch:
  hosts: ["https://opsvorn.example.com:443"]
  path: "/elasticsearch"
  api_key: "opsvorn:<OPSVORN_INGEST_KEY>"
```

**Fluent Bit:**

```ini
[OUTPUT]
    Name                es
    Match               *
    Host                opsvorn.example.com
    Port                443
    Path                /elasticsearch
    TLS                 On
    HTTP_User           opsvorn
    HTTP_Passwd         <OPSVORN_INGEST_KEY>
    Index               app-logs
    Suppress_Type_Name  On
```

**Vector:**

```yaml
sinks:
  opsvorn:
    type: elasticsearch
    inputs: [app_logs]
    endpoints: ["https://opsvorn.example.com/elasticsearch"]
    api_version: v8
    bulk:
      index: app-logs
    auth:
      strategy: basic
      user: opsvorn
      password: <OPSVORN_INGEST_KEY>
    compression: gzip
```

**Logstash:**

```
output {
  elasticsearch {
    hosts => ["https://opsvorn.example.com:443/elasticsearch"]
    user => "opsvorn"
    password => "<OPSVORN_INGEST_KEY>"
    index => "app-logs"
    data_stream => false
    ilm_enabled => false
    manage_template => false
  }
}
```

**curl:**

```sh
printf '%s\n' '{"create": {"_index": "app-logs"}}' \
  '{"@timestamp": "2026-12-13T10:00:00Z", "message": "Order 1042 shipped", "log.level": "info", "service.name": "checkout", "host.name": "web-1"}' \
  | curl -X POST https://opsvorn.example.com/elasticsearch/_bulk -H "Authorization: ApiKey <OPSVORN_INGEST_KEY>" \
      -H "content-type: application/x-ndjson" --data-binary @-
```

## Reference

### Endpoints

Every path below is relative to `/elasticsearch`.

| Path | Behaviour |
|---|---|
| `GET /` | Cluster info, so clients pass their version check (see below) |
| `POST /_bulk`, `POST /<index>/_bulk` (also `PUT`) | Bulk writes: `index`, `create`, `update` (with `doc`) and `delete` actions |
| `POST /<index>/_doc`, `PUT /<index>/_doc/<id>`, `PUT /<index>/_create/<id>`, `POST /<index>/_update/<id>` | Single-document writes |
| `_index_template`, `_component_template`, `_template`, `_ilm/policy`, `_ingest/pipeline`, `_data_stream`, `_license`, `_xpack`, `_cluster/health`, `_nodes`, `_refresh`, index `GET`/`HEAD`/`PUT`, `_mapping`, `_settings` | Answered with an Elasticsearch-shaped success, so outputs start without extra settings. Nothing is stored. |
| `_search`, `/<index>/_search` | Returns no hits. Query the logs in Opsvorn instead. |
| `_alias` | Returns 404 |

**Cluster version.** Opsvorn reports its version in this order of preference:

1. `OPSVORN_ELASTICSEARCH_VERSION`, if set
2. a Beat's own version, read from its User-Agent (7.x or later)
3. the major version from a `compatible-with` Accept header (7.17.25, 8.17.0 or 9.1.0)
4. 8.17.0

Every response carries `X-Elastic-Product: Elasticsearch`.

### Authentication

Send the ingest key in any of these ways:

- `Authorization: ApiKey base64(<id>:<key>)`, or a bare `ApiKey <key>`. Filebeat's `api_key: "<id>:<key>"` produces this, and any id works.
- `Authorization: Basic`, with any user name and the key as the password
- `Authorization: Bearer <key>`

Requests without a valid key get a 401 `security_exception` with `WWW-Authenticate` challenges for all three schemes.

### Bulk responses

The response has the same shape as Elasticsearch's: `{"took", "errors", "items": [{"create": {"_index", "_id", "status": 201, "result": "created", …}}]}`.

| Case | Result |
|---|---|
| `index`, `create`, or `update` with a `doc` | The item gets 201 and the document is stored as a log. Updates are stored as new logs, because Opsvorn logs are immutable. |
| `delete` | The item gets 404 `not_found`. Nothing is removed. |
| `update` with a `script`, or without a `doc` | The item gets 400 |
| A source line that isn't a JSON object | The item gets 400 `document_parsing_exception`. The other items are stored. |
| A malformed action line, a missing index or a missing final newline | The whole request gets 400 with Elasticsearch's error type |

### Document mapping

| Opsvorn field | Comes from (first present key) |
|---|---|
| message | `message`, `msg`, `log`, `event.original`, `short_message` |
| timestamp | `@timestamp`, `timestamp`, `time`, `ts`, `date`, `datetime`; if none is present, the receive time |
| status | `level`, `severity`, `status`, `loglevel`, `log_level`, `levelname`, `log.level`, `severity_text` |
| service | `service`, `service.name`, `dd.service` |
| env | `env`, `environment`, `service.environment`, `deployment.environment`, `dd.env` |
| version | `version`, `service.version`, `dd.version`, stored as the `version` tag |
| host | `host`, `hostname`, `host.name`, `host.hostname` |
| trace and span ids | `trace_id`, `traceId`, `trace.id`, `dd.trace_id`, `otel.trace_id` (span ids likewise) |
| source | `event.dataset` or `data_stream.dataset`. Otherwise the index name without its dates and versions, e.g. `filebeat-8.17.0-2026.01.02` → `filebeat` and `logs-nginx.access-default` → `nginx.access`. |
| tags | `index` (the target index), `labels.*`, the `tags` array, and `kubernetes.*` and `container.*` metadata flattened into tags (up to 40 tags) |
| attributes | Every other field, flattened with dots (`http.request.method`, `log.file.path`…) |

Both dotted keys (`"log.level"`) and nested objects (`{"log": {"level": …}}`) are read.

**Dropped:** `@version`, and the bulk metadata (`_id`, `routing`, `pipeline`).

### Limits

- Request bodies are limited to 16 MB compressed (`OPSVORN_INTAKE_MAX_BODY_MB`) and 64 MB after gzip decompression (`OPSVORN_INTAKE_MAX_DECOMPRESSED_MB`). Larger bodies get a 413. Lower the bulk size in Logstash, Beats or Vector if you hit this.
- When storage is saturated, Opsvorn returns 429 or 503 with `Retry-After: 30`. Every client named above retries these.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Filebeat or Logstash connects to port 9200 | The port is missing from `hosts`. Add `:443` (or your port). |
| `401 security_exception` | Wrong key, or the key was sent as the user name. Put it in the password or `api_key` field. |
| `the client noticed that the server is not Elasticsearch` | A proxy strips `X-Elastic-Product`. Let the header through. |
| Old Beats refuse the version | Set `OPSVORN_ELASTICSEARCH_VERSION` to the version your Beats expect. |
| Every log has source `app` | Without `event.dataset`, the index name sets the source. Use one index per application, or set `event.dataset`. |
| Items with status 400 | The documents aren't JSON objects, or they are scripted updates. The response's `items[].error.reason` gives the line. |

### Measured throughput

20 requests of 1,000 ECS documents each to `/_bulk`: **3,413 docs/s** (0.9 MB/s), measured end to end into the log store.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while about 30 other build agents were running (load average 40 to 54). Treat the figure as a lower bound. The log write path, not the parser, sets the limit.

### What was tested

**Tested against Opsvorn:**

- the official `@elastic/elasticsearch` client: `bulk` and `helpers.bulk`, single-document `index`, and its product check
- recorded Filebeat and Logstash request shapes
- the curl command

**Not run against Opsvorn (expected to work):**

- the Filebeat, Fluent Bit, Vector and Logstash configurations, which follow each tool's documentation
- the full sequence of startup calls each tool makes
- storing update actions as new logs, which is a design choice

## Try it locally

`PORT=4005 pnpm --filter @opsvorn/server exec tsx scripts/dev-shippers.ts` simulates Filebeat sending ECS logs from a `checkout-worker` service to `/elasticsearch/_bulk`. The traffic includes trace ids and a burst of errors during the simulated incident.

Sign in as `dev@example.com` / `opsvorn-dev-pass`.
