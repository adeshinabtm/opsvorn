# Graphite plaintext protocol

Opsvorn runs its own Graphite plaintext listener on TCP and UDP. collectd, carbon-relay, carbon-c-relay, statsd backends and anything else that speaks Graphite's line format can send metrics to it. Each line becomes one point in an Opsvorn gauge:

- Graphite 1.1 tags (`path;tag=value`) become metric tags.
- Templates can turn segments of dotted paths into a metric name and tags.

## Set up

### 1. Turn on the listener

The listener is off until a port is set. Configure it with environment variables on the Opsvorn server:

| Variable | Default | Meaning |
|---|---|---|
| `VIGIL_GRAPHITE_PORT` | off | TCP **and** UDP port. Graphite's usual port is `2003`. |
| `VIGIL_GRAPHITE_HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` to accept other machines. |
| `VIGIL_GRAPHITE_INGEST_KEY` | | Accept every line under this ingest key (see Authentication) |
| `VIGIL_GRAPHITE_ALLOW_UNAUTHENTICATED` | `false` | Accept lines without a key on a non-loopback address |
| `VIGIL_GRAPHITE_TEMPLATES` | | Templates that name metrics from path segments, separated by `;` or newlines (see Templates) |
| `VIGIL_GRAPHITE_MAX_CONNECTIONS` | `1000` | Maximum concurrent TCP connections |
| `VIGIL_GRAPHITE_IDLE_TIMEOUT_SECONDS` | `600` | Idle connections are closed after this many seconds |

Bind errors and invalid templates are logged at startup. They are also reported by `GET /api/v1/telemetry/setup` and shown in the Graphite guide under **Data sources → Get started**.

```sh
VIGIL_GRAPHITE_HOST=0.0.0.0 VIGIL_GRAPHITE_PORT=2003 VIGIL_GRAPHITE_INGEST_KEY=<VIGIL_INGEST_KEY> \
VIGIL_GRAPHITE_TEMPLATES='servers.* .host.measurement.field*' pnpm start
```

### 2. Point senders at Opsvorn

**collectd** (`collectd.conf`). Without `VIGIL_GRAPHITE_INGEST_KEY`, the key goes at the start of the prefix:

```
LoadPlugin write_graphite
<Plugin write_graphite>
  <Node "vigil">
    Host "opsvorn.example.com"
    Port "2003"
    Protocol "tcp"
    Prefix "<VIGIL_INGEST_KEY>.collectd."
    StoreRates true
    SeparateInstances true
  </Node>
</Plugin>
```

**carbon-relay** (Graphite 1.1+, the `[relay]` section of `carbon.conf`). Relays forward lines unchanged, so set `VIGIL_GRAPHITE_INGEST_KEY` on the Opsvorn server:

```ini
[relay]
RELAY_METHOD = consistent-hashing
REPLICATION_FACTOR = 1
DESTINATIONS = opsvorn.example.com:2003
DESTINATION_PROTOCOL = line
```

**carbon-c-relay.** The `rewrite` line adds the key, so the server doesn't need one:

```
cluster vigil
    forward
        opsvorn.example.com:2003 proto tcp
    ;
rewrite ^(.+)$ into <VIGIL_INGEST_KEY>.\1;
match * send to vigil;
```

**Shell:**

```sh
echo "<VIGIL_INGEST_KEY>.servers.web-1.cpu.user 12.5 $(date +%s)" | nc -w1 opsvorn.example.com 2003
echo "<VIGIL_INGEST_KEY>.checkout.orders;env=production;region=eu-west 3 $(date +%s)" | nc -w1 opsvorn.example.com 2003
```

### 3. Check that metrics arrive

Open **Metrics** and search for a metric name, e.g. `collectd.` or `cpu.user`. Under **Data sources → Get started**, the Graphite guide is marked live.

## Reference

### Line format

```
[<ingest key>.]<path>[;tag=value...] <value> [<timestamp>]
```

- **path:** the metric name, unless a template matches (see below). Lines are separated by newlines and may be up to 64 KiB long.
- **tags:** Graphite 1.1 tags. Tag values can't start with `~`. Tagged lines skip templates.
- **value:** a decimal number, e.g. `42`, `-1.5` or `2.5e3`. `NaN` and `Inf` are invalid.
- **timestamp:** Unix seconds; fractions are allowed. A missing or negative timestamp (`-1`, which some senders use) means now.

Every point is stored as a gauge, because Graphite doesn't distinguish counters from gauges. collectd's `StoreRates true` sends counters as rates, which suits gauges.

### Authentication

The listener runs in one of three modes, like the syslog listener:

| Mode | When it applies | Behaviour |
|---|---|---|
| `listener-key` | `VIGIL_GRAPHITE_INGEST_KEY` is set | Every line is accepted under that key. Best for relays. |
| `open` | The bind address is loopback, or `VIGIL_GRAPHITE_ALLOW_UNAUTHENTICATED=true` | No key is needed |
| `line-key` | Otherwise | Each path starts with an ingest key and a dot (`vgi_….servers.web-1.load`). The key is removed from the name. Lines without a valid key are dropped, with a server warning at most once a minute. |

### Field mapping

| Opsvorn field | Comes from |
|---|---|
| metric name | The path, minus the key prefix. When a template matches, the name is `<measurement>[.<field>]`. |
| kind | Always `gauge` |
| value | The value |
| timestamp | The timestamp, or the time the line was received |
| tags | The `;tag=value` pairs, the tags a template extracts from the path, and the template's fixed tags |
| host | The `host` tag, when present |

**Dropped:** the key prefix and the segments a template skips.

### Templates

Templates follow Telegraf's syntax: `[filter] template [tag=value,...]`. Each template part names a path segment:

| Part | Meaning |
|---|---|
| `measurement` | Part of the metric name. Several `measurement` segments are joined with dots. |
| `measurement*` | This segment and all remaining segments become part of the metric name |
| `field` or `field*` | Appended to the name after the measurement |
| any other name, e.g. `host` or `region` | A tag. A name used twice joins its segments with a dot. |
| empty (`..`) | The segment is skipped |

- **Filters** select which paths a template applies to. They match segment by segment, with the `*` and `?` wildcards.
- **Specificity.** When several templates match, the most specific filter wins: the one with more segments, then exact segments over wildcards.
- **Default template.** A template without a filter applies to every path. If no template matches, the path is used unchanged as the metric name.

| Template | Line | Result |
|---|---|---|
| `servers.* .host.measurement.field*` | `servers.web-1.cpu.user 12.5` | `cpu.user{host:web-1}` |
| `stats.* .measurement* region=eu` | `stats.api.requests 7` | `api.requests{region:eu}` |
| `host.measurement*` | `web-1.load.shortterm 0.4` | `load.shortterm{host:web-1}` |

### Limits and back-pressure

- Lines are written in batches of up to 1,000, at least once a second.
- When 20,000 points are waiting to be written, Opsvorn stops reading TCP connections until the backlog falls below 5,000. UDP datagrams that arrive meanwhile are dropped.
- If storage fails, up to 50,000 points are kept and retried.
- Lines longer than 64 KiB are truncated and then fail to parse.
- Invalid lines are counted as rejected for the `graphite` source. The first errors are shown on **Data sources**.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The server log says `dropped N lines without a valid ingest key` | Prefix paths with `<key>.`, or set `VIGIL_GRAPHITE_INGEST_KEY` |
| Metric names contain the hostname | Add a template, e.g. `servers.* .host.measurement.field*`, so the hostname becomes a tag |
| `invalid template` at startup | A template has more than three words, an invalid part, a `*` on a part other than `measurement` or `field`, two greedy parts, or a tag without a value. The error is also shown in the Graphite guide. |
| `invalid value "nan"` | collectd sends `nan` for unknown values. Those points are skipped. |
| Nothing arrives from other machines | `VIGIL_GRAPHITE_HOST` is still `127.0.0.1` |

### Measured throughput

One TCP connection sent 20,000 lines at **59,986 points/s**, measured end to end into the metric store. A first run reached 67,105 points/s.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while about 30 other build agents were running (load average 40 to 54). Treat the figures as a lower bound.

### What was tested

- **Tested against Opsvorn:**
  - the `graphite` npm client
  - plaintext lines sent over Node `net` and `dgram`
  - tags, templates and all three authentication modes
  - the batcher's back-pressure watermarks and retry buffer, with small limits and a simulated storage outage
- **Not run against Opsvorn (expected to work):** the collectd, carbon-relay and carbon-c-relay configurations. They follow each tool's documentation.

## Try it locally

```sh
PORT=4005 pnpm --filter @vigil/server exec tsx scripts/dev-shippers.ts
```

This starts Opsvorn with Graphite on TCP and UDP port 14105, using the template `servers.* .host.measurement.field*`. It sends collectd metrics from `web-1` and `web-2`, and tagged statsd-style lines.

- Set `SHIPPERS_GRAPHITE_PORT` to change the port.
- Sign in as `dev@example.com` / `vigil-dev-pass`.
