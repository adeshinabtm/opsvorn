# Infrastructure

Opsvorn keeps an inventory of the hosts it hears from and shows them as a host list (`/infrastructure`), a host map (`/infrastructure/map`) and a page per host (`/infrastructure/hosts/<name>`). Host metrics come from the built-in collector, the Opsvorn Agent, which runs inside every private-location runner and inside the server itself, or from any agent that already sends metrics to Opsvorn. Every check result also becomes a `synthetics.check.*` metric. All of these are regular metrics, so they can be graphed in the explorer, put on dashboards and alerted on by query monitors.

| Path | Contents |
| --- | --- |
| `apps/server/src/shared/infrastructure.ts` | Types, status thresholds, `parseHostTags`, the host search compiler (`@shared/infrastructure`) |
| `apps/server/src/telemetry/hosts/store.ts` | `recordHosts`, discovery from metric series, retention, muting, list/map/summary queries |
| `apps/server/src/telemetry/hosts/collect.ts`, `collect-linux.ts` | The collector (`HostCollector`) and its pure `/proc` parsers |
| `apps/server/src/telemetry/hosts/runner-metrics.ts` | Validation of the runner's `POST /runner/metrics` payload |
| `apps/server/src/telemetry/hosts/runtime.ts` | Background loops: the server's own collector, discovery and retention |
| `apps/server/src/telemetry/synthetics/` | Turns check results into `synthetics.check.*` metrics |
| `apps/server/src/api/infrastructure.ts` | REST API under `/api/v1/infrastructure` |
| `apps/server/src/runner/agent.ts` | The runner, which also runs the collector |
| `apps/web/src/pages/infrastructure/` | Host list, host map, host page, setup guide and the Overview card |
| `apps/server/scripts/dev-infra.ts` | Development server with simulated hosts |

## Hosts

### The inventory

The `hosts` table has one row per host name:

| Column | Meaning |
| --- | --- |
| `name` | Host name as reported (trimmed, at most 255 characters). It's the primary key, so the same name from two sources is one host |
| `tags` | `Record<string, string>`, the same shape as metric tags. Valueless tags such as `canary` have the value `""` |
| `meta` | Facts about the machine: `os`, `platform`, `arch`, `kernel`, `cpuCores`, `cpuModel`, `memoryTotalBytes`, `bootTime`, `ips`, `agentVersion`, `cloud {provider, region, instanceType}` and, for runners, `locationId` |
| `sources` | Where Opsvorn learned about the host (see below) |
| `first_seen_at`, `last_seen_at` | First and latest sighting |
| `last_report_at` | Latest report from an agent running on the host itself, or null |
| `muted_until`, `muted_reason` | Muting (see below) |

Tags and meta are merged: a new report overwrites the keys it sends and keeps the others. So a tag that's removed from an agent's configuration stays on the host until the host is deleted. The next report then brings the host back with only its current tags.

### Status

| Status | Last seen |
| --- | --- |
| `up` | Within 3 minutes |
| `stale` | 3 to 30 minutes ago |
| `down` | More than 30 minutes ago |

Status is computed when the inventory is read, from `last_seen_at`. Hosts that aren't seen for 7 days (`OPSVORN_HOST_RETENTION_DAYS`) are removed by an hourly job on the leader.

### Sources

| Source | Meaning |
| --- | --- |
| `opsvorn-agent` | Opsvorn Agent or the collector inside a private-location runner |
| `server` | The Opsvorn server's own collector |
| `metrics` | Discovered from the `host` of metric series, for example from StatsD, Prometheus or another agent |
| `otlp`, `datadog-agent`, `logs`, `spans` | Reserved for the intake, logs and APM features |

`opsvorn-agent`, `server` and `datadog-agent` are agents on the host itself, so their reports also set `last_report_at`.

**Discovery.** Every 60 seconds (5 seconds after start), the leader looks for metric series with a `host` that reported during the last 15 minutes and records those hosts with the source `metrics`. Tags that all of the host's recent series share (for example `env:prod`) become host tags, but discovery never replaces a tag the host already has, and it leaves hosts whose agent reported during the last 15 minutes alone. A host that only sends metrics can take up to a minute to appear.

### Muting and deleting

Muting a host (for a number of minutes, or until it's unmuted) shows a muted badge and the reason on the host, and the audit log records who did it. Muting is informational for now: it doesn't silence any monitor. Features that want to honor it can use the exports from `telemetry/hosts/store.ts`:

```ts
mutedHosts(ctx): Promise<Set<string>>                  // names of hosts that are muted now
isHostMuted(host: { mutedUntil: string | null }, now?: number): boolean
```

Deleting a host removes it from the inventory, not its metrics. A host that still reports comes back with its next report.

### Recording hosts from other features

Intake adapters (OTLP resource attributes, Datadog agent payloads, log and span hosts) record hosts with one call to `recordHosts` from `apps/server/src/telemetry/hosts/store.ts`:

```ts
await recordHosts(ctx, [{ name: 'web-1', source: 'otlp', tags: { env: 'prod' }, meta: { platform: 'linux', os: 'Ubuntu 24.04.1 LTS', cpuCores: 8 } }]);
```

```ts
interface HostReport {
  name: string;                      // trimmed; skipped when empty, over 255 characters or with control characters
  source: string;                    // one of HOST_SOURCES
  tags?: Record<string, string>;
  meta?: HostMeta;
  seenAt?: number;                   // epoch ms; defaults to now
  agent?: boolean;                   // sets last_report_at; defaults to true for the agent sources
}
```

`recordHosts(ctx, reports, now?)` creates unknown hosts, merges tags and meta, adds the source and moves `last_seen_at` (and `last_report_at` for agents) forward, never backward. Reports for the same name in one call are combined, and writes are chunked, so it's safe to pass a whole batch. It returns the number of hosts written. Call it once per batch rather than once per sample.

## The Opsvorn Agent

The collector reads the machine's CPU, memory, load, disk, network and disk I/O every 15 seconds and writes them with `writeMetrics`. It's cheap: on Linux it reads a few files under `/proc` and calls `statfs` once per mounted filesystem. It never starts processes. Errors are logged at most once a minute and never stop the process, and a filesystem that's slow to answer is skipped for 10 minutes.

### On a private-location runner

Runners report the machine they run on. Start one with the command under **Locations → Private locations**, and give it host tags with `OPSVORN_HOST_TAGS="env:prod,role:edge"`. In a container the runner doesn't report a host.

The runner posts to `POST /api/v1/runner/metrics` every 15 seconds with its location token. The host gets the source `opsvorn-agent`, the tag `location:<location name>` (also added to every sample) and a link to the location, so its page lists the checks that run there. Set `OPSVORN_RUNNER_HOST_METRICS=false` to run checks without reporting the host.

To monitor a machine that doesn't run checks, use [Opsvorn Agent](ingest.md#opsvorn-agent) with a write-only ingest key. No runner location is required. The agent reports `opsvorn_agent:true`, `cloud_provider`, `service`, `env` and optionally `cloud_region`.

### On the server

Each Opsvorn server instance reports its own machine with the source `server`, unless `OPSVORN_HOST_METRICS=false`. It's off in tests (`NODE_ENV=test` or under Vitest).

### Settings

| Variable | Where | Default | Description |
| --- | --- | --- | --- |
| `OPSVORN_HOST_METRICS` | Server | `true` | `false` stops the server from reporting its own host |
| `OPSVORN_RUNNER_HOST_METRICS` | Runner | `true` | `false` stops a runner from reporting its host |
| `OPSVORN_HOSTNAME` | Server, runner | `os.hostname()` | Host name to report |
| `OPSVORN_HOST_TAGS` | Server, runner | – | Host tags, for example `env:prod,role:web` (commas or spaces). At most 50 tags |
| `OPSVORN_HOST_RETENTION_DAYS` | Server | `7` | Days after which hosts that aren't seen anymore are removed from the inventory |

`pnpm start` and `pnpm runner` read `.env`. When a server and a runner run on the same machine from the same checkout, they both report it under the same name, and sums such as network traffic count it twice. Give the runner its own `OPSVORN_HOSTNAME`, or set `OPSVORN_RUNNER_HOST_METRICS=false` on it. In Docker, the reported name is the container's hostname unless `OPSVORN_HOSTNAME` is passed to the container.

### Metrics

The names follow the Datadog agent's, so dashboards and queries written for it work. Every sample has the tag `host` plus the configured host tags.

| Metric | Unit | Notes |
| --- | --- | --- |
| `system.cpu.user`, `system.cpu.system`, `system.cpu.idle` | percent | Percent of all cores' time |
| `system.cpu.iowait`, `system.cpu.stolen` | percent | Linux |
| `system.cpu.num_cores` | core | |
| `system.load.1`, `system.load.5`, `system.load.15` | | Load averages. Windows has none |
| `system.load.norm.1`, `system.load.norm.5`, `system.load.norm.15` | | Load divided by the number of cores |
| `system.mem.total`, `system.mem.used`, `system.mem.free`, `system.mem.usable` | byte | `usable` is the memory available to new processes, `used` is `total - usable` |
| `system.mem.cached` | byte | Linux |
| `system.mem.pct_usable` | fraction | `usable / total` |
| `system.swap.total`, `system.swap.used`, `system.swap.free` | byte | Linux |
| `system.disk.total`, `system.disk.used`, `system.disk.free` | byte | Tagged `device` and `mount`. Real filesystems only (ext4, xfs, btrfs, zfs, apfs…), one mount per device |
| `system.disk.in_use` | fraction | `used / (used + free)`, tagged like the other disk metrics |
| `system.net.bytes_rcvd`, `system.net.bytes_sent` | byte/second | Rate, tagged `device`. Linux. Loopback and container `veth` interfaces are skipped |
| `system.net.packets_in.count`, `system.net.packets_out.count` | packet | Count, tagged `device`. Linux |
| `system.net.errors` | error | Count of receive and send errors, tagged `device`. Linux |
| `system.io.r_s`, `system.io.w_s` | operation/second | Tagged `device`. Linux |
| `system.io.rkb_s`, `system.io.wkb_s` | kibibyte/second | Tagged `device`. Linux |
| `system.io.util` | percent | Time the device was busy, tagged `device`. Linux |
| `system.uptime` | second | |
| `system.processes.count` | process | Linux |
| `opsvorn.agent.running` | | Always 1. `sum:opsvorn.agent.running{*} by {host}` lists the reporting agents |

**Linux** uses `/proc` (`stat`, `meminfo`, `net/dev`, `diskstats`, `mounts`). **Other platforms** (macOS, Windows) use Node's portable APIs: CPU time from `os.cpus()`, `os.loadavg()`, `os.totalmem()` and `os.freemem()`, and `statfs` of the root filesystem. There's no network, disk I/O, swap, iowait or process count there, and the host page's network and disk I/O charts say so. On macOS, free memory leaves out memory the system can reclaim (file cache), so memory use reads high, often above 90%. Linux reports `MemAvailable`, which is accurate.

In a container, CPU, memory and load come from the container's `/proc`, which normally shows the whole machine. Network covers the container's interfaces, and disk covers its root filesystem and mounted volumes.

CPU percentages, network and disk I/O come from counters, which need two readings, so the collector's first round takes two readings a second apart. After that, rates are computed between consecutive rounds, and an interface or device whose counters went backward (a reset) is skipped for one round.

### Useful queries

| Question | Query |
| --- | --- |
| CPU in use per host | `100 - avg:system.cpu.idle{*} by {host}` |
| Memory in use, percent | `(1 - avg:system.mem.pct_usable{*} by {host}) * 100` |
| Fullest filesystems | `max:system.disk.in_use{*} by {host,mount} * 100` |
| Overloaded databases | `avg:system.load.norm.1{role:db} by {host}` |
| Traffic per interface | `sum:system.net.bytes_rcvd{host:web-1} by {device}` |
| Agents per location | `sum:opsvorn.agent.running{*} by {location}` |

## Synthetic check metrics

Every check result (from the server or a runner) is turned into metrics. Results are buffered and written every 10 seconds, by the instance that received them.

| Metric | Type | Unit | Value |
| --- | --- | --- | --- |
| `synthetics.check.duration` | distribution | millisecond | The check's latency. Heartbeats have no duration |
| `synthetics.check.up` | gauge | | 1 when the check succeeded (up or degraded), 0 when it failed |
| `synthetics.check.count` | count | | 1 per check, tagged `status`: `up`, `degraded` (slower than the monitor's degraded threshold) or `down` |

Tags:

| Tag | Value |
| --- | --- |
| `monitor` | Monitor name |
| `monitor_id` | Monitor id |
| `type` | Monitor type: `http`, `tcp`, `browser`, `heartbeat`… |
| `location` | Location name, for example `Local (server)` or `eu-west` |
| `service` | The monitor's service, when it has one |
| `status` | `synthetics.check.count` only |
| other | The monitor's own `key:value` tags (up to 40). They can't replace the tags above or `host` |

Example queries:

| Question | Query |
| --- | --- |
| Uptime %, per monitor | `avg:synthetics.check.up{*} by {monitor} * 100` |
| Uptime % of one monitor | `avg:synthetics.check.up{monitor:api-health} * 100` |
| p95 latency by location | `p95:synthetics.check.duration{*} by {location}` |
| Failing checks per type | `sum:synthetics.check.count{status:down} by {type}.as_count()` |

The monitor's name is read from a cache that refreshes every minute, so a renamed monitor reports under its new name within a minute. If more than 10,000 results are waiting to be written (for example while the database is unavailable), newer ones are dropped and counted in a warning.

## The UI

### Host list (`/infrastructure`)

A table of hosts with status, name, CPU, memory, load per core, fullest disk, network in and out, tags, operating system, sources (on wide screens) and last seen. The values are the latest from the last 10 minutes. Problems sort first by default. Click a column to sort, a tag to filter by it, or a row to open the host. Status chips above the table filter by status and show muted hosts, and the page refreshes every 30 seconds.

The search box uses the Opsvorn search language, with autocompletion for host tags:

| Search | Matches |
| --- | --- |
| `web` | Hosts with `web` anywhere in the name |
| `env:prod role:web` | Both tags (a space means AND) |
| `-env:staging`, `NOT env:staging` | Not tagged `env:staging` |
| `region:eu-*` | Wildcards |
| `env:prod OR role:(db OR cache)` | OR, value groups and parentheses |
| `cpu:>80`, `mem:>=90`, `disk:>85`, `load:>1` | Current CPU, memory or disk percent, or load per core |
| `cores:>=16` | Number of cores |
| `os:linux`, `os:ubuntu*`, `platform:darwin` | Operating system (`os` also matches the platform and its label, such as `macos`) |
| `status:down`, `muted:true`, `source:metrics` | Status, muting and source |
| `host:web-1`, `name:web-*` | The host name |

Any other field is a host tag.

### Host map (`/infrastructure/map`)

One cell per host, colored from green to red by **Fill**: CPU, memory, load per core or fullest disk. **Group by** takes up to three tag keys (for example `env` and `role`). Each group shows its host count and a button that filters the view to it. **Relative** spreads the colors between the lowest and highest value shown, and **Absolute** uses fixed ranges (0 to 100%, or 0 to 2 for load). Cells without data are gray. Hover a cell for its values and tags, and click it to open the host.

### Host page (`/infrastructure/hosts/<name>`)

The header shows status, muting, tags, operating system, cores, memory, uptime, agent version and when the host was first and last seen. Below it are charts for CPU (user, system, iowait), load (1, 5 and 15 minutes, with a line at the number of cores), memory (used and usable), disk in use by mount, network and disk I/O. They use the time range picker, drag to zoom and open in the metrics explorer. **Host details** lists the metadata and sources. For a runner, **Synthetic checks from this host** lists the monitors that run on its location with their status and a latency chart.

The header links to the host's metrics, logs and traces, to dashboards and to a new query monitor on its CPU. Responders can mute and unmute, and admins can delete the host.

### Links

| URL | Opens |
| --- | --- |
| `/infrastructure?q=<search>&status=up,stale,down&sort=<sort>&order=asc\|desc&page=<n>` | Host list. `sort` is one of `name`, `status`, `cpu`, `mem`, `load`, `disk`, `net_in`, `net_out`, `os`, `last_seen`, `first_seen` |
| `/infrastructure/map?fill=cpu\|mem\|load\|disk&group=env,role&scale=abs&q=<search>&status=…` | Host map |
| `/infrastructure/hosts/<url-encoded name>?t=4h` (or `from` and `to`) | Host page |

`hostLinks(name)` from `apps/web/src/pages/infrastructure/HostPage.tsx` builds the links to a host's metrics, logs, traces and a new monitor. The monitor link is `/monitors/new?type=metric&def=<url-encoded JSON {queries: [{name: 'a', source: 'metrics', query: 'avg:system.cpu.user{host:<name>}'}]}>`.

## API

Reads need the viewer role. Muting needs a responder and deleting an admin, and both are written to the audit log.

| Endpoint | Description |
| --- | --- |
| `GET /api/v1/infrastructure/hosts?q=&status=&sort=&order=&limit=&offset=` | `{hosts: HostRow[], total, counts: {up, stale, down, muted}}`. `limit` is 1 to 5,000 (default 100). `counts` ignore the `status` filter, for the status chips |
| `GET /api/v1/infrastructure/hosts/:name` | `{host: HostRow, location: HostLocationInfo \| null}`. `location` is set for runners: `{id, name, region, online, lastSeenAt, version, monitors: [{id, name, type, status, locationStatus, lastResultAt, lastLatencyMs, lastMessage}]}` |
| `GET /api/v1/infrastructure/map?fill=&group=&q=&status=` | `{fill, unit, min, max, group, total, counts, groups: [{key: Record<string, string \| null>, hosts: [{name, status, muted, value, tags}]}]}`. Hosts without a group tag are in a group with `null` |
| `GET /api/v1/infrastructure/summary` | `{total, byStatus: {up, stale, down}, muted, byOs: [{os, count}], bySource: [{source, count}]}` |
| `GET /api/v1/infrastructure/tags` | `{tags: [{key, count, values: [{value, count}]}]}` for search suggestions |
| `POST /api/v1/infrastructure/hosts/:name/mute` | Body `{minutes?: 1..525600 \| null, reason?: string}`. Without `minutes`, the host stays muted until it's unmuted. Returns the host |
| `POST /api/v1/infrastructure/hosts/:name/unmute` | Returns the host |
| `DELETE /api/v1/infrastructure/hosts/:name` | `{ok: true}` |

```ts
interface HostRow {
  name: string;
  status: 'up' | 'stale' | 'down';
  muted: boolean;
  mutedUntil: string | null;          // ISO; null when not muted or muted until unmuted
  mutedReason: string | null;
  tags: Record<string, string>;
  meta: HostMeta;
  sources: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  lastReportAt: string | null;
  metrics: {
    cpu: number | null;               // percent
    mem: number | null;               // percent
    load: number | null;              // 1-minute load
    loadNorm: number | null;          // per core
    disk: number | null;              // percent, fullest mount
    netIn: number | null;             // byte/second, all interfaces
    netOut: number | null;
  };
}
```

An invalid search returns 400 with `Invalid search: …`. The types are exported from `@shared/infrastructure`.

### Runner metrics

`POST /api/v1/runner/metrics` with `Authorization: Bearer vgr_…`:

```ts
{
  host: { name: string; tags?: Record<string, string>; meta?: HostMeta };
  samples: Array<{
    name: string;                     // letters, digits, _ and dots, starting with a letter
    kind: 'gauge' | 'count' | 'rate' | 'distribution';
    timestamp: number;                // epoch ms, at most 1 hour old and 10 minutes ahead
    value: number;
    tags: Record<string, string>;
    unit?: string | null;
    description?: string | null;
  }>;                                 // at most 1,000 per request
}
```

Samples are stored under the host's name with the `location` tag added, and the response is `{accepted, rejected, errors?}` from `writeMetrics`. A timestamp outside the window fails the request with a 400 that mentions the runner's clock.

## Kubernetes

The **Kubernetes** tab (`/infrastructure/kubernetes`) shows clusters sent by the `opsvorn-k8s` Helm chart, an OpenTelemetry Collector or a Datadog Agent you already run: an overview with problems first, an explorer of nodes, namespaces, workloads, pods, Services and the other objects, a pod map, and a page per object with its status, containers, Kubernetes events, logs, traces and metrics. Every node is also a host here, with source `kubernetes` (an agent's report of the same machine keeps its details; the node fills what is missing), and a node's host page has a **Kubernetes pods** card listing the pods it runs, linking back to the node's Kubernetes page. Setup, the field mapping, the problem rules, the API and the limits are in [Kubernetes](../ingest/kubernetes.md).

## Development

```bash
pnpm build
PORT=3997 pnpm --filter @opsvorn/server exec tsx scripts/dev-infra.ts
```

`scripts/dev-infra.ts` runs Opsvorn in memory with the server's collector (as `opsvorn-server-1`), a private location served by a real runner process (as `edge-runner-fra-1`), 38 simulated hosts with 24 hours of history and live updates (including hot, stale, down and muted hosts), and HTTP monitors so synthetic check metrics flow. Sign in as `dev@example.com` with `opsvorn-dev-pass`. `DEV_INFRA_EMPTY=1` starts without hosts, to see the setup screen.

Tests: `apps/server/test/infrastructure.test.ts` (inventory, discovery, API, runner endpoint, synthetic metrics) and `apps/server/test/infrastructure-collect.test.ts` (parsers and the collector).

## Known limitations

- Muting doesn't silence monitors yet.
- Network, disk I/O, swap, iowait and process counts are collected on Linux only, and memory use on macOS reads high (see [Metrics](#metrics)).
- Tags removed from an agent's configuration stay on the host until it's deleted.
- A runner and a server on the same machine report it twice unless they use different names.
- There's no Windows-specific collection beyond Node's portable APIs, and no per-process or container metrics.
