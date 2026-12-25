# Network

Opsvorn watches the network in three ways. **Flows** (NetFlow v5/v9, IPFIX and sFlow v5 from routers and switches, or JSON from your own scripts) show who talks to whom, on which ports and how much. **SNMP** polling tracks the health of routers, switches and firewalls and of every interface, and the trap receiver records what the devices report on their own. **Path tests** run traceroute to a target on a schedule and track latency, loss and route changes hop by hop. It all lives under **Network** in the sidebar (`/network`) and under `/api/v1/network` in the API.

Flow, SNMP and path data are also written as regular metrics (`network.*`, `snmp.*`, `sflow.*`). So they can be graphed in the explorer, put on dashboards and alerted on by [query monitors](monitors.md). Devices that stop answering, interfaces that go down, critical traps and path targets that stop answering page the service they belong to.

| Path | Contents |
| --- | --- |
| `apps/server/src/shared/network.ts` | Types, labels and defaults shared with the web app (`@shared/network`) |
| `apps/server/src/telemetry/network/collector.ts` | The UDP collectors: one socket per address and port, with each datagram recognized by its header |
| `apps/server/src/telemetry/network/netflow.ts`, `sflow.ts` | NetFlow v5, v9 and IPFIX decoders; the sFlow v5 decoder (plus an encoder for tests and the demo) |
| `apps/server/src/telemetry/network/aggregate.ts`, `enrich.ts`, `endpoints.ts` | Per-minute aggregation and `network.flow.*` metrics; names, kinds and services for addresses; endpoint labels |
| `apps/server/src/telemetry/network/queries.ts`, `rollup.ts` | Flow queries (top lists, series, map, DNS), exporters, the trap list and the overview; hourly rollups and retention |
| `apps/server/src/telemetry/network/ber.ts`, `snmp.ts`, `oids.ts` | SNMP v1/v2c: BER encoding, the client (GET, GETNEXT, GETBULK and walks), OIDs and trap names |
| `apps/server/src/telemetry/network/devices.ts`, `profiles.ts` | Device polling, status, paging, events and `snmp.*` metrics; where each vendor exposes CPU and memory |
| `apps/server/src/telemetry/network/traps.ts`, `discovery.ts`, `paths.ts` | The trap receiver, subnet discovery and path tests |
| `apps/server/src/telemetry/network/settings.ts`, `runtime.ts` | Settings and environment overrides; the background loops |
| `apps/server/src/telemetry/network/agent.ts`, `ip.ts` | A simulated SNMP agent and trap sender (tests and the demo only); IP and CIDR helpers |
| `apps/server/src/api/network.ts` | REST API under `/api/v1/network` and the JSON flow intake `POST /v1/network/flows` |
| `apps/web/src/pages/network/` | Overview, Flows, Map, Devices, device page, Traps, Path tests, path test page and Settings |
| `apps/server/scripts/demo-network.ts`, `demo-network-topology.ts` | The demo's network: simulated devices, exporters, traps and path tests |
| `apps/server/scripts/dev-network.ts` | Development server with the demo's network |

## Getting started

1. **Install the [Opsvorn Agent](ingest.md#opsvorn-agent)** on a Linux machine your devices can reach, with `OPSVORN_NETFLOW_PORT=2055`, `OPSVORN_TRAPS_PORT=162` and `OPSVORN_LISTEN_HOST=0.0.0.0`. It forwards flows and traps to your workspace over HTTPS. **Network → Settings → Collectors** shows the command.
2. **Point your exporters at that machine.** The Settings page shows ready-made snippets. The same snippets are in [Sending flows](#sending-flows).
3. **Add SNMP devices** with **Network → Devices → Add device**, or scan a subnet in **Settings → Discovery** and pick what it finds.
4. **Label your address space** in **Settings → Endpoint labels**, or from a script, so flows show names and services instead of bare addresses.
5. **Add path tests** for the destinations that matter with **Network → Path tests → New path test**.

Give devices and path tests a service, so problems page that service's on-call.

## Collectors

The Opsvorn Agent takes NetFlow, IPFIX and sFlow on one port (`OPSVORN_NETFLOW_PORT`) and traps on another (`OPSVORN_TRAPS_PORT`). Port 162 needs no redirection there: the installer gives the agent the permission it needs. Admit only your devices in the firewall, because neither protocol has a password.

The rest of this section is about the server's own collectors, for setups where Opsvorn runs in the same network. Hosted workspaces are reachable over HTTPS only and never open them.

| Collector | Default port (UDP) | Environment variable |
| --- | --- | --- |
| NetFlow v5 / v9 | 2055 | `OPSVORN_NETFLOW_PORT` |
| IPFIX | 4739 | `OPSVORN_IPFIX_PORT` |
| sFlow v5 | 6343 | `OPSVORN_SFLOW_PORT` |
| SNMP traps | 9162 | `OPSVORN_SNMP_TRAP_PORT` |

All four are off until an admin turns them on in Settings. Settings also hold their ports and the address they listen on (`0.0.0.0` by default).

- **Environment variables.** A collector's variable turns it on at that port whatever the settings say, and the Settings page shows it as set by the environment. The value must be a whole number from 0 to 65535. `OPSVORN_NETWORK_LISTEN_HOST` overrides the listen address.
- **IPv6.** An IPv6 listen address binds an IPv6 socket. `::` also accepts IPv4 where the operating system allows it.
- **Port 0** binds a free port, which is reported as `boundPort`.

Traps default to port 9162 rather than the standard 162, because ports below 1024 need root. Either point devices at 9162 or redirect the standard port:

```bash
iptables -t nat -A PREROUTING -p udp --dport 162 -j REDIRECT --to-ports 9162
```

Collectors set to the same address and port share one socket, and each datagram is recognized by its first bytes:

| First bytes | Format |
| --- | --- |
| `0x30` | SNMP |
| A 32-bit 5 | sFlow v5 |
| A 16-bit 5, 9 or 10 | NetFlow v5, NetFlow v9 or IPFIX |

So any flow collector accepts all three flow formats, and a single port can receive everything. Traps are accepted only on a port where the trap collector is on.

The exporter of a flow is the datagram's source address, except for sFlow, which uses the agent address inside the datagram. Sockets ask for a 4 MB receive buffer.

Every server instance runs the collectors and aggregates what it receives. Instances re-read the settings every 30 seconds, and the instance that saved a change rebinds at once.

### Collector status

The Collectors card on the Overview and Settings pages, and `GET /api/v1/network/collectors`, report these fields for each collector:

- `enabled`, `port` and `source` (`settings` or `env`).
- `boundPort`, `listening` and `error` (for example, a port that's already in use).
- `datagrams`, `dropped` and `lastDatagramAt`.

`dropped` counts three kinds of datagram:

- Datagrams that couldn't be decoded.
- NetFlow v9 and IPFIX data that arrived before its template.
- Traps rejected for their community or the rate limit.

The counters belong to the instance that answers the request, and they restart at zero with it.

## Sending flows

**Settings → Collectors** shows these snippets with the ports filled in. Below, `10.0.0.10` stands for the machine that runs the agent. The agent takes every format on port 2055, so use that port in the IPFIX and sFlow examples too; the ports shown there are the defaults of the server's own collectors.

Cisco IOS and IOS XE (Flexible NetFlow, v9):

```text
flow exporter OPSVORN
 destination 10.0.0.10
 transport udp 2055
 export-protocol netflow-v9
!
flow monitor OPSVORN-MONITOR
 exporter OPSVORN
 record netflow ipv4 original-input
!
interface GigabitEthernet0/0
 ip flow monitor OPSVORN-MONITOR input
```

Linux hosts with softflowd (use `-v 10` and port 4739 to send IPFIX):

```bash
softflowd -i eth0 -n 10.0.0.10:2055 -v 9 -t maxlife=60
```

sFlow with hsflowd, in `/etc/hsflowd.conf` (hsflowd needs the collector's IP address):

```text
sflow {
  sampling = 400
  polling = 20
  collector { ip = <OPSVORN_IP> udpport = 6343 }
}
```

Flows are counted in the minute they arrive, and long-lived connections are only reported when the exporter's active timeout expires. Keep that timeout at 60 seconds or less, for example with `cache timeout active 60` in a Cisco flow monitor or `-t maxlife=60` for softflowd.

SNMP traps (Cisco):

```text
snmp-server host 10.0.0.10 version 2c <community> udp-port 9162
snmp-server enable traps snmp linkdown linkup coldstart
```

To test the trap receiver from any machine with Net-SNMP installed, send a linkDown for interface 2:

```bash
snmptrap -v 2c -c <community> 10.0.0.10:9162 '' 1.3.6.1.6.3.1.1.5.3 1.3.6.1.2.1.2.2.1.1.2 i 2
```

### JSON intake

Hosts and scripts that see connections themselves (conntrack, eBPF or cloud flow logs) can post flow records over HTTP. Authenticate with an [ingest key](ingest.md#ingest-keys) (`vgi_…`):

```bash
curl -X POST "https://10.0.0.10/v1/network/flows" \
  -H "Authorization: Bearer <OPSVORN_INGEST_KEY>" -H "content-type: application/json" \
  -d '{"flows":[{"src":"10.0.1.21","dst":"10.0.11.5","dstPort":5432,"bytes":182000,"packets":140}]}'
```

The request follows these rules:

- **Body.** `{exporter?, flows: [...]}` with at most 50,000 flows.
- **Flow fields.** Each flow is `{src, dst, srcPort = 0, dstPort = 0, protocol = 6, bytes, packets = 0, flows = 1, tcpFlags = 0}`. `protocol` is a number or a name such as `udp`.
- **Exporter.** `exporter` must be an IP address, and defaults to the request's source address.
- **Content.** The body is JSON (`application/json` or `text/plain`). Compressed bodies are accepted as described in [Requests and responses](ingest.md#requests-and-responses).
- **Response.** `202 {accepted, rejected, errors}`, where `errors` lists at most 10 problems.

These flows are shown with the format "Opsvorn Agent".

## Flows

### Records

Every format is decoded into the same one-way record: source and destination address (IPv4 or IPv6), ports, protocol, TCP flags, input and output interface, bytes, packets and flows. Sampling is already applied. Each format is handled as follows:

- **NetFlow v5** takes the sampling interval from the header.
- **NetFlow v9 and IPFIX** read sampling from options templates (per exporter, observation domain and sampler) or from sampling fields in the record. Options records that carry an interface name (`ifName`) name the exporter's interfaces. Templates are kept for 2 hours, and at most 20,000 of them.
- **Byte and packet counters** are read in this order: delta, initiator, total, then post counters. Bidirectional records (reverse counters with PEN 29305, or firewall initiator and responder counters) become two records, one in each direction.
- **sFlow** scales each sampled packet by the sampling rate. Bytes are the frame length × the rate, packets are the rate, and every sample counts as one flow. Packet headers are decoded through VLAN, QinQ and MPLS tags.
- **sFlow counter samples** update the exporter's interfaces (speed, status and rates) and become [`sflow.interface.*` metrics](#metrics).

### Aggregation

Records are summed in memory per minute of arrival and per conversation. A conversation is the combination of exporter, source, destination, protocol and service port:

- **Service port.** The well-known port when only one side has one, otherwise the lower of the two ports. It's 0 for protocols other than TCP, UDP and SCTP.
- **Direction.** An address is external if its label kind is `external`, or if it has no label and is a public address. Traffic from an external address is `inbound` (`external` when both ends are external), traffic to an external address is `outbound`, and everything else is `internal`.

Each instance writes closed minutes every 10 seconds, in batches of 500 rows, and keeps up to 50,000 rows to retry if the database is unavailable. Within a minute, only the busiest conversations by bytes are kept: 5,000 by default (the `topConversations` setting). The others are folded into "Other conversations" rows per exporter and direction, so totals stay exact. At most 200,000 conversations are tracked live per minute; anything beyond that goes straight to the "other" rows.

Per-interface traffic (from the flows' input and output interfaces) is stored separately in `network_flow_interfaces`.

### Names and services

Each address is named when its flow is aggregated, in this order:

1. An endpoint label for the exact address.
2. A monitored SNMP device with that address. The device's `service` tag becomes the service.
3. An infrastructure host that reported the address (`meta.ips`) in the last 7 days. The host's `service` tag becomes the service.
4. The longest endpoint label block that contains the address.
5. Otherwise `internal` (private and unique local, loopback, link-local, CGNAT, unspecified, multicast and reserved ranges) or `external`.

An exact label (`/32` or `/128`) on a device's address renames it but keeps the link to the device. With **Reverse DNS** on, external addresses that have no name are named from their PTR records. Lookups are cached for an hour (20,000 names), run 4 at a time and queue at most 2,000. The index of labels, devices and hosts is rebuilt every 60 seconds, and right away on the instance that changes a label or a device. Up to 100,000 addresses are remembered between rebuilds.

### Endpoint labels

Labels name an address or a CIDR block and can give it a kind (`pod`, `service`, `vm`, `network`, `external` or `custom`, the default) and a service. Each `cidr` has one label. Responders manage them in **Settings → Endpoint labels**, where labels are created with the source `ui`.

Scripts can keep a whole set of labels in sync. `PUT /api/v1/network/endpoints/sources/:source` upserts the labels it's given, taking over addresses that other sources labeled, and deletes every other label of that source:

```bash
curl -X PUT "https://opsvorn.example.com/api/v1/network/endpoints/sources/kubernetes" \
  -H "Authorization: Bearer <OPSVORN_API_KEY>" -H "content-type: application/json" \
  -d '{"endpoints":[{"cidr":"10.42.1.0/24","name":"checkout pods","kind":"pod","service":"checkout"},{"cidr":"52.84.0.0/15","name":"CloudFront","kind":"external"}]}'
```

It returns `{upserted, deleted}`. A source name is 1 to 64 letters, digits, `_`, `.`, `:` or `-`, and starts with a letter or digit. A source can own up to 20,000 labels.

### Querying flows

The Flows page, the overview and the API group flows by any of these dimensions:

| `groupBy` | Groups by |
| --- | --- |
| `src`, `dst` | Source or destination address |
| `conversation` | Source, destination, protocol and service port |
| `port`, `protocol`, `exporter` | Service port, IP protocol or exporter |
| `src_service`, `dst_service`, `service_pair` | Source service, destination service, or the pair ("Service → service") |
| `direction` | `internal`, `inbound`, `outbound` or `external` |

Series show `bps` (the default), `pps`, `bytes`, `packets` or `flows`.

Every flow query accepts these filters:

| Filter | Matches |
| --- | --- |
| `ip` | Either side |
| `srcIp`, `dstIp` | One side |
| `port` | The service port |
| `protocol` | A number or a name |
| `exporter` | The exporter |
| `service` | Either side's service |
| `direction` | The direction |
| `q` | Free text over addresses, names and services |

The traffic map draws services, hosts or addresses as nodes. At the service level, unlabeled internal addresses become `(unlabeled)` and external ones `(external)`. Traffic within a single node isn't drawn. The DNS view lists servers and clients from traffic on port 53 over TCP or UDP.

Series contain only complete steps, and the newest 20 seconds are held back so the last point doesn't dip while a minute is still being written. Steps with no traffic are 0. The series step depends on the range:

| Range | Step |
| --- | --- |
| Up to 1 hour | 1 minute |
| Up to 6 hours | 5 minutes |
| Up to 2 days | 1 hour |
| Up to 14 days | 6 hours |
| Longer | 1 day |

A series is the top groups plus an "Everything else" series for the rest.

### Minute and hourly tables

Ranges of up to 6 hours that start within the minute retention (less an hour) read the minute rows. Longer or older ranges read the hourly rollups, plus minute rows at either edge that aren't rolled up yet. When hourly rows answer, the step is at least an hour. Responses say which tables answered in `resolution`: `minute`, `hour` or `mixed`.

The rollup runs on the leader every 5 minutes. It waits until an hour has been closed for 5 minutes, and catches up at most 24 hours per run. It keeps the busiest `topConversations` conversations of each hour and folds the rest into "other" rows. The `network.rollup` setting records how far the hourly tables are complete.

## SNMP devices

### Adding a device

Responders add devices on the Devices page or with `POST /api/v1/network/devices`:

| Field | Default | Notes |
| --- | --- | --- |
| `name` | | Unique |
| `host` | | A host name or an IP address |
| `port` | 161 | |
| `locationId` | none | The [private location](../synthetics.md#private-locations) that reads it (**Connect from**). Empty for Opsvorn itself, which only reaches public addresses |
| `version` | `2c` | `2c` or `1` |
| `community` | `public` | Encrypted at rest and always returned masked. Send it only to change it |
| `profile` | `auto` | See below |
| `intervalSeconds` | 60 | 10 seconds to 1 day |
| `timeoutMs` | 2,000 | 100 to 30,000 |
| `retries` | 1 | 0 to 5 |
| `enabled` | `true` | A disabled device is `paused` |
| `tags` | `{}` | Up to 50. Copied onto the device's metrics |
| `serviceId` | none | The service to page |
| `severity` | `high` | `critical`, `high`, `warning` or `info` for the alerts it opens |
| `alertInterfaces` | `true` | Page when an interface goes down |

**Test connection** (`POST /api/v1/network/devices/test`) reads the system group and counts the interfaces before you save. It shows the vendor and the profile that `auto` would pick. To test an existing device without retyping its community, send the masked community (`••••••••`) with its `deviceId`. With a `locationId`, the test runs from that location.

While a device's location is offline, the device is `pending`, shows why, and pages nobody.

### Profiles

`auto` picks a profile from the device's sysObjectID. Profiles only differ in where CPU and memory are read. Interfaces always come from IF-MIB, using 64-bit counters when the agent has them.

| Profile | sysObjectID prefix | CPU | Memory |
| --- | --- | --- | --- |
| `cisco` | `1.3.6.1.4.1.9.` | CISCO-PROCESS-MIB (busiest CPU, 1-minute average) | CISCO-MEMORY-POOL-MIB |
| `juniper` | `1.3.6.1.4.1.2636.` | JUNIPER-MIB operating table (busiest component) | JUNIPER-MIB operating table |
| `fortinet` | `1.3.6.1.4.1.12356.` | FORTINET-FORTIGATE-MIB system scalars | FORTINET-FORTIGATE-MIB system scalars |
| `arista` | `1.3.6.1.4.1.30065.` | HOST-RESOURCES-MIB (average of processors) | HOST-RESOURCES-MIB RAM |
| `paloalto` | `1.3.6.1.4.1.25461.` | HOST-RESOURCES-MIB (busiest processor) | HOST-RESOURCES-MIB RAM |
| `mikrotik` | `1.3.6.1.4.1.14988.` | HOST-RESOURCES-MIB (average of processors) | HOST-RESOURCES-MIB RAM |
| `ubiquiti` | `1.3.6.1.4.1.41112.`, `1.3.6.1.4.1.4413.` | HOST-RESOURCES-MIB (average of processors) | HOST-RESOURCES-MIB RAM |
| `net-snmp` | `1.3.6.1.4.1.8072.` | UCD-SNMP-MIB (100 − idle) | HOST-RESOURCES-MIB RAM |
| `generic` | anything else | HOST-RESOURCES-MIB (average of processors) | HOST-RESOURCES-MIB RAM |

### Polling and status

The leader polls due devices every 5 seconds, 8 at a time. Polls of the same device never overlap, and **Poll now** runs the same code. A poll reads the following:

- The system group: name, description, object ID, location, contact and uptime.
- CPU and memory.
- Every interface's status, speed and counters. Counters become per-second rates (bits, packets, errors and discards) and utilization.

Interfaces the agent no longer lists are deleted.

| Status | Meaning |
| --- | --- |
| `pending` | Not polled yet |
| `up` | Answering, and no alerting interface is down |
| `warning` | Answering, but an alerting interface is down |
| `down` | The last poll failed |
| `paused` | Disabled |

An interface counts as down when it's administratively up but its operational status is `down` or `lowerLayerDown`. Interfaces that were up when first seen are alerting by default. Turn alerting off for a port with **Alert when this interface goes down** on the device page, or with `PATCH …/devices/:id/interfaces/:ifIndex`.

### Events and paging

A failed poll marks the device `down` and writes an "unreachable over SNMP" [change event](events.md), except for a device that has never answered. After 3 failed polls in a row, the next polls back off: the interval × 2^(failures − 3), up to the larger of the interval and 5 minutes. A successful poll writes a "reachable again" event. Interfaces going down or up write events too, at most 10 per poll plus a summary.

When the device has a service:

- **Unreachable devices.** After 3 failed polls in a row, Opsvorn opens an alert on the service (deduplicated as `network:device:<id>`). The service's on-call is paged like for any other alert, and the alert resolves when the device answers again.
- **Down interfaces.** With `alertInterfaces` on, every alerting interface that goes down opens its own alert (`network:device:<id>:if:<ifIndex>`), which resolves when the interface comes back.

Pausing or deleting a device, or moving it to another service, resolves its alerts. Turning `alertInterfaces` off resolves its interface alerts.

## Traps

The receiver accepts SNMP v1 traps, v2c traps and informs. Informs are acknowledged once they pass the community and rate checks. It applies these checks:

- **Communities.** With an empty list (the default), any community is accepted. Otherwise, only the communities listed in **Settings → SNMP traps** are accepted (up to 20, encrypted at rest).
- **Rate limit.** Each source address can send bursts of 200 traps, refilled at 50 per second.
- **Buffering.** Traps are buffered (at most 5,000, dropping the oldest) and written every 250 ms.

A trap is linked to the device with the same address as its sender, or else to the device at the agent address the trap carries (the v1 agent address, or `snmpTrapAddress` in v2c). Each trap gets a name, a summary and named varbinds (for example `ifOperStatus.3`). It also gets a severity:

| Severity | Traps |
| --- | --- |
| `critical` | linkDown, bgpBackwardTransition, bgpBackwardTransNotification, upsTrapOnBattery, ciscoEnvMonRedundantSupplyNotification, ciscoEnvMonFanNotification, jnxPowerSupplyFailure, jnxFanFailure, jnxOverTemperature, fgTrapVpnTunDown |
| `warning` | coldStart, warmStart, authenticationFailure, egpNeighborLoss, ospfNbrStateChange, vrrpTrapNewMaster, upsTrapAlarmEntryAdded, ciscoEnvMonTemperatureNotification, fgTrapHaSwitch |
| `ok` | linkUp, bgpEstablished, bgpEstablishedNotification, fgTrapVpnTunUp |
| `info` | entConfigChange, upsTrapTestCompleted, clogMessageGenerated, ciscoConfigManEvent and every trap Opsvorn doesn't know |

Traps are then handled as follows:

- **Change events.** Traps of the severity set in **Record as events** or worse (`warning` by default; `critical`, `ok` or `none` are the other choices) become [change events](events.md). The event is titled "<device>: <summary>" and aggregated as `network:trap:<address>:<trap name>`. It's tagged `source:snmp-trap` with `trap`, `severity` and `device`, and gets the device's `service` tag as its service.
- **Link traps.** linkDown and linkUp make the device poll right away. Interface paging comes from that poll, not from the trap.
- **Critical traps.** Other critical traps from a device with a service open an alert on it. The alert is deduplicated per device and per BGP peer, per VPN tunnel, or per trap name and interface. The matching `ok` trap (bgpEstablished, fgTrapVpnTunUp…) resolves it.

## Discovery

Admins scan an IPv4 block in **Settings → Discovery** (`POST /api/v1/network/discoveries`). A scan works as follows:

- **Probes.** Every address of the block, at most 1,024 (a `/22`), gets an SNMP v2c request for its system group. Probes run 64 at a time, with a 1-second timeout each. The defaults are port 161 and community `public`.
- **Location.** Choose a private location under **Connect from** to scan a block of your own network (`locationId`). The devices you add from the scan are read from there too.
- **Results.** Agents that answer appear while the scan runs, with their vendor, the profile `auto` would pick, and whether they're already monitored.
- **Limits.** Each server instance runs at most 2 scans at a time.

Responders then add the agents they pick as devices (`POST …/discoveries/:id/add`). The devices use the scan's port and community, version `2c` and profile `auto`. Each device gets the name you picked, else its sysName, else its address, with `-2`, `-3` and so on added to duplicate names. Finished scans are kept for 7 days. A scan that's still running after 15 minutes (for example, after a restart) is marked failed.

## Path tests

A path test runs `traceroute -n -q 3 -w 1 -m <maxHops> <target>` on a schedule, at most 4 at a time and for at most 60 seconds each. It starts at Opsvorn, or inside your network when you choose a private location. The runner's Docker image includes `traceroute`; on your own machine, install it (`apt-get install traceroute`), otherwise its tests show `unsupported`.

| Field | Default | Notes |
| --- | --- | --- |
| `name` | | |
| `target` | | A host name or an IP address |
| `locationId` | none | The private location the test starts from. Empty for Opsvorn itself |
| `maxHops` | 20 | 1 to 64 |
| `intervalSeconds` | 300 | 60 seconds to 1 day |
| `enabled`, `tags`, `serviceId` | `true`, `{}`, none | |
| `severity` | `high` | For the alert it opens |

Each run records every hop's address, name (from the same index as flows, or reverse DNS), the three round trips and the loss. Latency is the target's average round trip, and loss is the target's loss (100% when it isn't reached).

Path tests react to changes as follows:

- **Route changes.** A changed route must be seen on two runs in a row before it counts. It then writes a warning event "Path to <target> changed (<name>)" with the routes before and after. Charts mark route changes.
- **Unreachable targets.** After 3 unreachable runs in a row, Opsvorn writes an event and, if the test has a service, opens an alert. The first run that reaches the target again writes "reachable again" and resolves the alert.

Statuses are `pending`, `reachable`, `unreachable`, `error`, `unsupported` and `paused`.

## Metrics

| Metric | Type and unit | Tags |
| --- | --- | --- |
| `network.flow.bytes`, `network.flow.packets` | Count (byte, packet), 10-second buckets | `exporter`, `protocol` (a name such as `tcp`), `direction`, `port` (a well-known service port, or `other`), `src_service`, `dst_service` (`none` without one) |
| `snmp.device.reachable` | Gauge, 1 or 0 | Device tags (see below) |
| `snmp.device.poll_duration` | Gauge, millisecond | Device tags |
| `snmp.device.interfaces_down` | Gauge | Device tags |
| `snmp.device.uptime` | Gauge, second | Device tags |
| `snmp.device.cpu`, `snmp.device.memory` | Gauge, percent | Device tags |
| `snmp.interface.status` | Gauge, 1 up or 0 down | Device tags, `interface`, `if_index` |
| `snmp.interface.in_bps`, `out_bps` | Gauge, bit/second | Same |
| `snmp.interface.in_pps`, `out_pps` | Gauge, packet/second | Same |
| `snmp.interface.in_errors`, `out_errors` | Gauge, error/second | Same |
| `snmp.interface.in_discards`, `out_discards` | Gauge, packet/second | Same |
| `snmp.interface.in_utilization`, `out_utilization` | Gauge, percent of the interface speed | Same |
| `sflow.interface.in_bps`, `out_bps`, `in_pps`, `out_pps`, `in_errors`, `out_errors`, `in_discards`, `out_discards`, `in_utilization`, `out_utilization` | As for `snmp.interface.*`, from sFlow counter samples | `exporter`, `if_index`, `interface` |
| `network.path.reachable` | Gauge, 1 or 0 | The test's tags, `path_test`, `target` |
| `network.path.hops` | Gauge | Same |
| `network.path.loss` | Gauge, percent | Same |
| `network.path.latency` | Gauge, millisecond | Same |

Device tags are the device's own tags (except `host` and `device`), plus `device` (its name) and `vendor` (lowercase). Interface metrics are written only for interfaces that are administratively up.

| Question | Query |
| --- | --- |
| Flow traffic per exporter, in bits per second | `sum:network.flow.bytes{*} by {exporter}.as_rate() * 8` |
| Outbound traffic per service | `sum:network.flow.bytes{direction:outbound} by {src_service}.as_rate() * 8` |
| Busiest interfaces | `max:snmp.interface.in_utilization{*} by {device,interface}` |
| Interfaces with errors | `sum:snmp.interface.in_errors{*} by {device,interface}` |
| Devices not answering | `min:snmp.device.reachable{*} by {device}` |
| Latency per path test | `avg:network.path.latency{*} by {path_test}` |

See [metric queries](metrics.md#metric-queries) for the syntax.

## The UI

**Network** in the sidebar opens these tabs. Each tab keeps the time range in the URL (`t=1h`, or `from` and `to`) and carries it to the other tabs.

| Page | Shows | URL parameters |
| --- | --- | --- |
| Overview (`/network`) | Traffic, top talkers, top ports, service-to-service traffic, collectors, devices needing attention, recent traps and DNS servers | |
| Flows (`/network/flows`) | A chart and top list grouped by any dimension, with filters. Click an address for its peers, ports and traffic | `by`, `metric`, the [filters](#querying-flows), `inspect=<ip>` |
| Map (`/network/map`) | The traffic map at service, host or address level | `level`, `limit`, `direction`, `node` |
| Devices (`/network/devices`) | Devices with vendor, interfaces, CPU, memory, traffic, uptime and last poll. **Add device**, **Scan a subnet** | `q`, `status`, `new=1` |
| Device (`/network/devices/:id`) | Traffic, CPU and memory, errors and discards, poll time, interfaces, details, flows through the device and recent traps. **Poll now** | `if=<ifIndex>` |
| Traps (`/network/traps`) | The trap log with a severity histogram, the most frequent traps and filters. Click a trap for its varbinds | `severity`, `deviceId`, `sourceIp`, `q`, `trap` |
| Path tests (`/network/paths`) | Tests with status, route, latency, loss and the last route change. **New path test** | `new=1` |
| Path test (`/network/paths/:id`) | Latency, loss and hop count with route changes marked, the current route hop by hop, recent runs, details and the routes seen. **Run now** | `run` |
| Settings (`/network/settings`) | Collectors with exporter snippets, SNMP traps, processing and retention, exporters (rename them), endpoint labels and discovery | |

## Settings and retention

Settings are stored under `network.settings` and changed by admins in **Network → Settings** or with `PUT /api/v1/network/settings`.

| Setting | Default | Range |
| --- | --- | --- |
| `collectors.<kind>.enabled`, `.port` | Off; 2055, 4739, 6343, 9162 | Ports 0 to 65535 |
| `listenHost` | `0.0.0.0` | An IP address |
| `trapCommunities` (Accepted communities) | Empty: any community | Up to 20 |
| `trapEvents` (Record as events) | `warning` | `critical`, `warning`, `ok` or `none` |
| `reverseDns` | Off | |
| `topConversations` (Conversations kept per minute) | 5,000 | 100 to 100,000 |
| `retention.flowsMinuteHours` (Minute flows) | 48 hours | 2 to 336 hours |
| `retention.flowsHourlyDays` (Hourly flows) | 30 days | 1 to 400 days |
| `retention.trapsDays` (Traps) | 30 days | 1 to 400 days |
| `retention.pathRunsDays` (Path test runs) | 14 days | 1 to 400 days |

Retention runs on the leader every hour:

- **Flows.** Minute rows (flows and interfaces) are deleted once they're older than the retention and rolled up. Deletes run in batches of 10,000 rows, at most 50 batches per run.
- **Traps and path test runs.** They're deleted after their retention.
- **Exporters.** Exporters that have been silent for longer than the hourly retention (and at least 7 days) are removed.

### Tables

| Table | Contents |
| --- | --- |
| `network_flows`, `network_flows_hourly` | Conversations per minute and per hour. Each row has the exporter, both addresses with the name, kind and service they had when aggregated, protocol, service port, bytes, packets, flows and TCP flags |
| `network_flow_interfaces`, `network_flow_interfaces_hourly` | Bytes, packets and flows per exporter interface and direction |
| `network_exporters` | Exporters seen: formats, sampling rate, counters, display name and interfaces (from sFlow counter samples) |
| `network_endpoints` | Endpoint labels |
| `network_devices`, `network_interfaces` | SNMP devices and their interfaces with the latest rates |
| `network_traps` | The trap log |
| `network_discoveries` | Discovery scans and what they found |
| `network_path_tests`, `network_path_runs` | Path tests and their runs, with hops |

## Background work

| Loop | Every | Runs on |
| --- | --- | --- |
| `network.flush` | 10 s | Every instance: writes closed minutes, exporters and flow metrics |
| `network.settings` | 30 s | Every instance: reloads settings and rebinds collectors |
| `network.enrich` | 60 s | Every instance: rebuilds the address index |
| `network.devices` | 5 s | Leader: polls due devices |
| `network.paths` | 10 s | Leader: runs due path tests |
| `network.rollup` | 5 min | Leader: hourly rollups |
| `network.retention` | 1 h | Leader: retention, stale discoveries and exporters |

## API

Reads need the viewer role. Devices, path tests, endpoint labels, exporter names and adding discovered devices need a responder. Settings and discovery scans need an admin. Every change is written to the audit log.

Time ranges are `from` and `to`, as epoch milliseconds or ISO 8601. They default to the last hour (the last day for traps), and a range can be at most 400 days.

| Endpoint | Description |
| --- | --- |
| `GET /api/v1/network/summary?from=&to=` | `NetworkSummary`: collectors, traffic with a series, top talkers, ports and service pairs, device counts and problem devices, trap counts and recent traps, path test counts, labels and DNS servers |
| `GET /api/v1/network/collectors` | `CollectorStatus[]` for the answering instance |
| `GET /api/v1/network/settings` | `{settings, envOverrides, listenHostOverride}`, with communities masked |
| `PUT /api/v1/network/settings` | A partial `NetworkSettings` (see [Settings and retention](#settings-and-retention)). In `trapCommunities` (at most 40 entries), the mask `••••••••` keeps the stored community at that position and `""` drops it. Returns the settings view plus `collectors` |
| `GET /api/v1/network/flows/top?groupBy=&limit=&<filters>` | `FlowTopResponse`. `groupBy` defaults to `conversation`. `limit` is 1 to 500 (default 25) |
| `GET /api/v1/network/flows/series?groupBy=&metric=&limit=&<filters>` | `FlowSeriesResponse`. Defaults to `groupBy=src` and `metric=bps`. `limit` is 1 to 20 (default 8) |
| `GET /api/v1/network/flows/facets` | `{exporters, services, protocols, ports}` seen in the range, for filter pickers |
| `GET /api/v1/network/flows/ip/:ip` | `FlowIpDetail`: the address's name, sent and received totals, peers, ports and a series |
| `GET /api/v1/network/map?level=&limit=&<filters>` | `{level, from, to, nodes, edges}`. `level` is `service` (the default), `host` or `ip`. `limit` is 5 to 300 (default 60) |
| `GET /api/v1/network/dns?limit=` | `{from, to, servers, clients}`. `limit` is 1 to 200 (default 25) |
| `GET /api/v1/network/exporters` | `NetworkExporter[]` with formats, sampling, counters and interfaces |
| `PATCH /api/v1/network/exporters/:ip` | Body `{name: string \| null}`. Returns the exporter |
| `GET /api/v1/network/profiles` | `[{id, name, vendor, description}]` |
| `GET /api/v1/network/devices?q=&status=` | `NetworkDevice[]`. `status` is a comma-separated list |
| `POST /api/v1/network/devices` | Body as in [Adding a device](#adding-a-device). 201 with the device. A duplicate name returns 409 |
| `POST /api/v1/network/devices/test` | Body `{host, port?, version?, community?, profile?, timeoutMs?, retries?, deviceId?, locationId?}`. Returns `{ok, latencyMs, error, sysName, sysDescr, sysObjectId, vendor, profile, interfaces}` |
| `GET /api/v1/network/devices/:id` | `NetworkDevice` plus `interfaces`, `exporter` (when the device also exports flows) and `recentTraps` |
| `PATCH /api/v1/network/devices/:id` | Any device field. Returns the device |
| `DELETE /api/v1/network/devices/:id` | `{ok: true}` |
| `POST /api/v1/network/devices/:id/poll` | Polls now. Returns `{outcome: {ok, status, error, interfaces, pollMs}, device}` |
| `PATCH /api/v1/network/devices/:id/interfaces/:ifIndex` | Body `{alerting: boolean}`. Returns the interface |
| `GET /api/v1/network/traps?severity=&deviceId=&sourceIp=&q=&limit=` | `{traps, total, bySeverity, histogram, stepMs, topNames}`. `severity` is a comma-separated list. `limit` is 1 to 1,000 (default 200) |
| `GET /api/v1/network/discoveries` | The latest 20 scans |
| `GET /api/v1/network/discoveries/:id` | `{id, cidr, port, status, total, scanned, found: [{ip, sysName, sysDescr, sysObjectId, vendor, profile, latencyMs, deviceId}], error, startedBy, startedAt, finishedAt}` |
| `POST /api/v1/network/discoveries` | Body `{cidr, port?, community?, locationId?}`. 202 with the scan, which runs in the background |
| `POST /api/v1/network/discoveries/:id/add` | Body `{picks: [{ip, name?}], intervalSeconds?, serviceId?, tags?}` with 1 to 1,024 picks. Returns `{devices, discovery}` |
| `GET /api/v1/network/paths` | `PathTest[]` |
| `POST /api/v1/network/paths` | Body as in [Path tests](#path-tests). 201 with the test |
| `GET /api/v1/network/paths/:id?limit=` | `PathTestDetail`: the test, its latest runs (1 to 500, default 100) and the distinct routes among them |
| `PATCH /api/v1/network/paths/:id`, `DELETE /api/v1/network/paths/:id` | Update a test (returns the test), or delete it (`{ok: true}`) |
| `POST /api/v1/network/paths/:id/run` | Runs now. Returns `{run, test}` |
| `GET /api/v1/network/endpoints?q=&source=&kind=&limit=` | `NetworkEndpoint[]`. `limit` defaults to 5,000 |
| `POST /api/v1/network/endpoints` | Body `{cidr, name, kind?, service?, tags?}`. 201 with the label |
| `PATCH /api/v1/network/endpoints/:id`, `DELETE /api/v1/network/endpoints/:id` | Update a label (returns the label), or delete it (`{ok: true}`) |
| `PUT /api/v1/network/endpoints/sources/:source` | Body `{endpoints: [...]}`. Replaces the source's labels and returns `{upserted, deleted}` |
| `POST /v1/network/flows` | The [JSON intake](#json-intake), with an ingest key |

```ts
interface FlowTopRow {
  key: string;
  label: string;                      // "checkout-1 → orders-db · 5432/tcp (postgres)"
  src?: FlowEndpointRef;              // src, dst and conversation groups
  dst?: FlowEndpointRef;
  port?: number;
  protocol?: number;
  bytes: number;
  packets: number;
  flows: number;
  bps: number;                        // average over the range
  share: number;                      // 0–1 of all bytes in the range
}

interface FlowEndpointRef {
  ip: string;
  name: string | null;
  kind: 'host' | 'device' | 'pod' | 'service' | 'vm' | 'network' | 'external' | 'custom' | 'internal' | null;
  service: string | null;
}

interface FlowTopResponse {
  groupBy: FlowGroupBy;
  from: string;
  to: string;
  rows: FlowTopRow[];
  total: { bytes: number; packets: number; flows: number; bps: number };
  resolution: 'minute' | 'hour' | 'mixed';
}

interface FlowSeriesResponse {
  groupBy: FlowGroupBy;
  metric: 'bps' | 'pps' | 'bytes' | 'packets' | 'flows';
  stepMs: number;
  from: string;
  to: string;
  series: { key: string; label: string; points: [number, number][] }[];  // [epoch ms, value]; "__other__" is everything else
}

interface NetworkDevice {
  id: string;
  name: string;
  host: string;
  port: number;
  version: '1' | '2c';
  community: string;                  // always masked
  profile: string;
  intervalSeconds: number;
  timeoutMs: number;
  retries: number;
  enabled: boolean;
  tags: Record<string, string>;
  serviceId: string | null;
  severity: string;
  alertInterfaces: boolean;
  status: 'pending' | 'up' | 'warning' | 'down' | 'paused';
  sysName: string | null;
  sysDescr: string | null;
  sysObjectId: string | null;
  sysLocation: string | null;
  sysContact: string | null;
  vendor: string | null;
  uptimeSeconds: number | null;
  cpuPct: number | null;
  memPct: number | null;
  lastPollAt: string | null;
  lastOkAt: string | null;
  nextPollAt: string | null;
  failures: number;                   // failed polls in a row
  lastError: string | null;
  pollMs: number | null;
  lastChangeAt: string | null;
  createdAt: string;
  interfaceCounts: { total: number; up: number; down: number; adminDown: number };
  inBps: number | null;               // sum over the interfaces
  outBps: number | null;
}

interface NetworkTrap {
  id: number;
  receivedAt: string;
  sourceIp: string;
  deviceId: string | null;
  sourceName: string | null;
  version: '1' | '2c' | 'inform';
  trapOid: string;
  trapName: string;                   // "linkDown", or the OID when unknown
  severity: 'critical' | 'warning' | 'info' | 'ok';
  summary: string;
  uptimeSeconds: number | null;
  varbinds: { oid: string; name: string | null; type: string; value: string | number | null }[];
}

interface PathHop {
  ttl: number;
  ip: string | null;                  // null when the hop didn't answer
  name: string | null;
  rttMs: number | null;               // average of the answered probes
  lossPct: number;
  rtts: (number | null)[];
}
```

A few more examples, with a personal API key (`vgl_…`, created under **Profile → API keys**):

```bash
# Add a router that pages the Checkout service
curl -X POST "https://opsvorn.example.com/api/v1/network/devices" \
  -H "Authorization: Bearer <OPSVORN_API_KEY>" -H "content-type: application/json" \
  -d '{"name":"core-rtr-1","host":"10.0.0.1","community":"<community>","serviceId":"<service id>","tags":{"site":"fra1"}}'

# Top outbound talkers between two times
curl -G "https://opsvorn.example.com/api/v1/network/flows/top" -H "Authorization: Bearer <OPSVORN_API_KEY>" \
  -d groupBy=src -d direction=outbound -d limit=10 -d from=2026-12-14T08:00:00Z -d to=2026-12-14T14:00:00Z

# Critical and warning traps of the last day
curl -G "https://opsvorn.example.com/api/v1/network/traps" -H "Authorization: Bearer <OPSVORN_API_KEY>" -d severity=critical,warning

# Scan a subnet (admin), then add two of the agents it found
curl -X POST "https://opsvorn.example.com/api/v1/network/discoveries" \
  -H "Authorization: Bearer <OPSVORN_API_KEY>" -H "content-type: application/json" \
  -d '{"cidr":"10.0.0.0/24","community":"<community>"}'
curl -X POST "https://opsvorn.example.com/api/v1/network/discoveries/<id>/add" \
  -H "Authorization: Bearer <OPSVORN_API_KEY>" -H "content-type: application/json" \
  -d '{"picks":[{"ip":"10.0.0.2"},{"ip":"10.0.0.3","name":"edge-sw-2"}],"intervalSeconds":60}'

# Trace the route to Stripe every 5 minutes
curl -X POST "https://opsvorn.example.com/api/v1/network/paths" \
  -H "Authorization: Bearer <OPSVORN_API_KEY>" -H "content-type: application/json" \
  -d '{"name":"Stripe API","target":"api.stripe.com","serviceId":"<service id>"}'
```

## Development

```bash
pnpm build
PORT=4026 pnpm --filter @opsvorn/server exec tsx scripts/dev-network.ts
```

`scripts/dev-network.ts` runs Opsvorn in memory with the demo's network. Sign in as `dev@example.com` with `opsvorn-dev-pass`. Seeding takes about 30 seconds. The workspace contains:

- **Devices.** Nine simulated SNMP devices answering on loopback: office-sw-1 is down, lab-fw-1 is paused, tor-b1 has lost an uplink, and tor-c1's lab uplink flaps.
- **Flows.** Three exporters (NetFlow v9, IPFIX and sFlow) whose datagrams go through the real collector, with six hours of minute flows and a week of hourly flows behind them.
- **Traps.** A day of traps, plus live ones.
- **Path tests.** Four path tests with a day of runs.
- **Discovery.** A finished scan of `10.0.0.0/24`.

The UDP collectors listen on `HOST` (default `127.0.0.1`) at the same port number as `PORT` (default 4026), unless `OPSVORN_NETFLOW_PORT` and the other collector variables say otherwise. You can send your own datagrams there; the trap community is `acme-traps`:

```bash
snmptrap -v 2c -c acme-traps 127.0.0.1:4026 '' 1.3.6.1.6.3.1.1.5.3 1.3.6.1.2.1.2.2.1.1.7 i 7
```

`pnpm demo` includes the same network, with the collectors on their default ports on `127.0.0.1`.

Tests: `apps/server/test/network-flows.test.ts` (decoders, aggregation, enrichment, rollups and queries), `apps/server/test/network-snmp.test.ts` (BER, the client, polling, traps, discovery and path tests) and `apps/server/test/network-api.test.ts` (the API and the intake).

## Known limitations

- Flows are timed by arrival, not by the exporter's timestamps. Long-lived flows land in the minute their record arrives, so keep active timeouts at 60 seconds or less.
- The same traffic seen by two exporters is counted twice. There's no deduplication across exporters, and no per-interface filter for flows yet.
- sFlow counts one flow per sample. NetFlow v9 and IPFIX data that arrives before its template is dropped, and templates are forgotten after 2 hours without a refresh.
- Minutes that arrive after their hour was rolled up are missing from the hourly tables. The rollup relies on leader election and has no lock of its own.
- Traps, flows and exporters are linked to a device by the address it was added with, so add devices by IP address. Two devices with the same address share a name.
- SNMPv3 isn't supported, discovery only scans IPv4 with v2c, and a device's `warning` status only counts interfaces that are alerting.
- Collector status and counters are per instance, and traps rejected by the rate limit or community only show up in `dropped`.
- A critical trap without a matching recovery trap leaves its alert open until it's resolved by hand. There's no API to fetch a single trap.
- Path tests need the `traceroute` program where they start: on the server, or on the private location's machine.
