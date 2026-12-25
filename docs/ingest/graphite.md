# Graphite plaintext protocol

The [Opsvorn Agent](../telemetry/ingest.md#opsvorn-agent) receives Graphite's plaintext protocol on TCP and UDP and forwards it to your workspace over HTTPS. collectd, carbon-relay, carbon-c-relay, statsd backends and anything else that speaks Graphite's line format can send metrics to it. Each line becomes one point in an Opsvorn gauge:

- Graphite 1.1 tags (`path;tag=value`) become metric tags.
- Templates can turn segments of dotted paths into a metric name and tags.

## Set up

### 1. Turn on Graphite in the agent

```sh
curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo env \
  OPSVORN_URL=https://opsvorn.example.com \
  OPSVORN_INGEST_KEY=<OPSVORN_INGEST_KEY> \
  OPSVORN_GRAPHITE_PORT=2003 \
  OPSVORN_GRAPHITE_TEMPLATES='servers.* .host.measurement.field*' \
  sh
```

The port takes both TCP and UDP. `OPSVORN_GRAPHITE_TEMPLATES` is optional and turns path segments into tags (see [Templates](#templates)); separate several with `;`. To receive from other machines, add `OPSVORN_LISTEN_HOST=0.0.0.0` and admit only those senders in the firewall, because Graphite has no password. Leave out the address and the key where the agent already runs.

### 2. Point senders at the agent

**collectd** (`collectd.conf`):

```
LoadPlugin write_graphite
<Plugin write_graphite>
  <Node "opsvorn">
    Host "127.0.0.1"
    Port "2003"
    Protocol "tcp"
    Prefix "collectd."
    StoreRates true
    SeparateInstances true
  </Node>
</Plugin>
```

**carbon-relay** (Graphite 1.1+, the `[relay]` section of `carbon.conf`). When carbon itself uses port 2003 on this machine, give the agent another port, here 2103:

```ini
[relay]
RELAY_METHOD = consistent-hashing
REPLICATION_FACTOR = 1
DESTINATIONS = 127.0.0.1:2103
DESTINATION_PROTOCOL = line
```

**carbon-c-relay:**

```
cluster opsvorn
    forward
        127.0.0.1:2103 proto tcp
    ;
match * send to opsvorn;
```

**Shell:**

```sh
echo "servers.web-1.cpu.user 12.5 $(date +%s)" | nc -w1 127.0.0.1 2003
echo "checkout.orders;env=production;region=eu-west 3 $(date +%s)" | nc -w1 127.0.0.1 2003
```

### 3. Check that metrics arrive

Open **Metrics** and search for a metric name, e.g. `collectd.` or `cpu.user`. Under **Data sources → Get started**, the Graphite guide is marked live.

## Reference

### Line format

```
<path>[;tag=value...] <value> [<timestamp>]
```

- **path:** the metric name, unless a template matches (see below). Lines are separated by newlines and may be up to 64 KiB long.
- **tags:** Graphite 1.1 tags. Tag values can't start with `~`. Tagged lines skip templates.
- **value:** a decimal number, e.g. `42`, `-1.5` or `2.5e3`. `NaN` and `Inf` are invalid.
- **timestamp:** Unix seconds; fractions are allowed. A missing or negative timestamp (`-1`, which some senders use) means now.

Every point is stored as a gauge, because Graphite doesn't distinguish counters from gauges. collectd's `StoreRates true` sends counters as rates, which suits gauges.

### Field mapping

| Opsvorn field | Comes from |
|---|---|
| metric name | The path. When a template matches, the name is `<measurement>[.<field>]`. |
| kind | Always `gauge` |
| value | The value |
| timestamp | The timestamp, or the time the line was received |
| tags | The `;tag=value` pairs, the tags a template extracts from the path, and the template's fixed tags |
| host | The `host` tag, when present |

**Dropped:** the segments a template skips.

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

### Troubleshooting

`journalctl -u opsvorn-agent` shows what the agent received and any problem. Invalid lines are counted as rejected for the `graphite` source, and the first errors are shown on **Data sources**.

| Symptom | Cause and fix |
|---|---|
| Metric names contain the hostname | Add a template, e.g. `servers.* .host.measurement.field*`, so the hostname becomes a tag |
| A template is refused | It has more than three words, an invalid part, a `*` on a part other than `measurement` or `field`, two greedy parts, or a tag without a value |
| `invalid value "nan"` | collectd sends `nan` for unknown values. Those points are skipped. |
| Nothing arrives from other machines | The agent answers its own machine only. Add `OPSVORN_LISTEN_HOST=0.0.0.0` and open the port in the firewall. |

## The server's own listener

For development, the server can also receive Graphite itself. The variables are `OPSVORN_GRAPHITE_*` in `apps/server/src/telemetry/shippers/config.ts`. Hosted workspaces are reachable over HTTPS only.

```sh
PORT=4005 pnpm --filter @opsvorn/server exec tsx scripts/dev-shippers.ts
```

This starts Opsvorn with Graphite on TCP and UDP port 14105, using the template `servers.* .host.measurement.field*`. It sends collectd metrics from `web-1` and `web-2`, and tagged statsd-style lines.

- Set `SHIPPERS_GRAPHITE_PORT` to change the port.
- Sign in as `dev@example.com` / `opsvorn-dev-pass`.
