# Syslog

The [Opsvorn Agent](../telemetry/ingest.md#opsvorn-agent) receives syslog and forwards it to your workspace over HTTPS. Servers running rsyslog or syslog-ng, and network devices such as routers, firewalls, hypervisors and storage arrays, send it RFC 5424 or RFC 3164 messages over UDP or TCP. Each message becomes an Opsvorn log:

- severity sets the status
- APP-NAME sets the service
- HOSTNAME sets the host

Every sender also appears on **Infrastructure** as a host.

## Set up

### 1. Turn on syslog in the agent

To collect what a Linux host itself logs you need no syslog setup: install the agent with `OPSVORN_JOURNAL=true`. For everything else, give the agent a port:

```sh
curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo env \
  OPSVORN_URL=https://opsvorn.example.com \
  OPSVORN_INGEST_KEY=<OPSVORN_INGEST_KEY> \
  OPSVORN_SYSLOG_PORT=514 \
  sh
```

The port takes both TCP and UDP. To receive from other machines and devices, add `OPSVORN_LISTEN_HOST=0.0.0.0` and admit only those senders in the firewall, because syslog has no password. Leave out the address and the key where the agent already runs.

### 2. Point your senders at the agent

`127.0.0.1` stands for the machine itself and `10.0.0.10` for the address of a machine that runs the agent.

**rsyslog.** Save this as `/etc/rsyslog.d/60-opsvorn.conf` and restart rsyslog. The queue holds messages while the agent restarts.

```
action(type="omfwd" target="127.0.0.1" port="514" protocol="tcp"
       TCP_Framing="octet-counted" template="RSYSLOG_SyslogProtocol23Format"
       queue.type="LinkedList" queue.size="100000" action.resumeRetryCount="-1")
```

**syslog-ng.** Save this as `/etc/syslog-ng/conf.d/opsvorn.conf` and restart syslog-ng. The system source is `s_src` on Debian and Ubuntu, and `s_sys` on RHEL.

```
destination d_opsvorn { syslog("127.0.0.1" transport("tcp") port(514)); };
log { source(s_src); destination(d_opsvorn); };
```

**Devices.**

```
! Cisco IOS / IOS-XE
logging host 10.0.0.10 transport tcp port 514
logging trap informational
logging origin-id hostname
service timestamps log datetime msec localtime show-timezone

# Juniper Junos (RFC 5424)
set system syslog host 10.0.0.10 port 514
set system syslog host 10.0.0.10 any notice
set system syslog host 10.0.0.10 structured-data

# VMware ESXi
esxcli system syslog config set --loghost='tcp://10.0.0.10:514'
esxcli network firewall ruleset set --ruleset-id=syslog --enabled=true
esxcli system syslog reload
```

**Shell.** Useful to try the connection.

```sh
logger --server 127.0.0.1 --port 514 --tcp --rfc5424 --tag checkout 'Hello from the shell'
```

### 3. Check that messages arrive

- Open **Logs** and filter on `source:syslog`.
- Within a minute, each sender shows up on **Infrastructure**.
- Under **Data sources → Get started**, the Syslog guide is marked live and syslog appears in the volume counts.

## Reference

### Transports

| Transport | Framing |
|---|---|
| UDP | One message per datagram. A datagram that holds several messages is split before each `\n<PRI>`. |
| TCP | RFC 6587 octet counting (`<len> <msg>`), or messages ending in LF, CRLF or NUL. The framing is detected for each message, so a sender can mix them. |

### Formats

- **RFC 5424:** `<PRI>1 TIMESTAMP HOSTNAME APP-NAME PROCID MSGID [SD] MSG`, including NILVALUEs (`-`), escaped SD values and a UTF-8 BOM.
- **RFC 3164 and its common variants:** `<PRI>Mmm dd hh:mm:ss host tag[pid]: msg`. Also accepted:
  - a missing PRI, read as user.notice (13)
  - ISO 8601 timestamps
  - a year or a zone name after the time
  - Cisco sequence numbers and `%FAC-SEV-MNEMONIC` codes
- **JSON messages** are merged the same way as HTTP logs:
  - `message` or `msg` becomes the message.
  - `level` becomes the status.
  - `trace_id` and `span_id` link the log to its trace.
  - The other fields become attributes.

### Field mapping

| Opsvorn field | Comes from |
|---|---|
| message | MSG, after any JSON merge |
| status | Severity: 0–2 → `critical`, 3 → `error`, 4 → `warn`, 5–6 → `info`, 7 → `debug`. A JSON `level` takes precedence. |
| service | APP-NAME (the tag, in RFC 3164), unless `[opsvorn service="…"]` is set |
| env | `[opsvorn env="…"]` |
| host | HOSTNAME, or the sender's IP address if there is none |
| timestamp | TIMESTAMP, or the time the message was received if there is none |
| source | `syslog` |
| tags | `facility` (e.g. `local0`), plus any tags from `[opsvorn tags="team:core,pci"]` |
| trace and span ids | JSON `trace_id` and `span_id` in the message |
| attributes | `syslog.facility`, `syslog.severity`, `syslog.procid`, `syslog.msgid`, `syslog.sender` (the peer IP) and `syslog.device_time`. Every SD parameter is kept as `syslog.sd.<sd-id>.<param>`. Cisco messages also get `cisco.sequence`, `cisco.facility`, `cisco.severity` and `cisco.mnemonic`. |

**Dropped:**

- the `opsvorn` SD element (its key, service, env and tags are applied, not stored)
- the syslog VERSION field

**Timestamps.**

- **Zone.** RFC 3164 timestamps usually have no zone. Opsvorn reads them as UTC, unless the device adds a zone name such as `UTC` or `CEST`. `IST` and `AET` are ambiguous, so they are also read as UTC.
- **Year.** When the year is missing, Opsvorn assumes the current year. Exceptions:
  - A time more than a day in the future means last year (e.g. `Dec 31` received on January 1).
  - A January 1 time received on December 31 means next year (a device clock slightly ahead).
- **Old clocks.** A device whose clock is behind the log retention period would otherwise lose every message. For those messages, Opsvorn uses the time it received them and keeps the original in `syslog.device_time`.

### Troubleshooting

`journalctl -u opsvorn-agent` shows what the agent received and any problem.

| Symptom | Cause and fix |
|---|---|
| `port 514 is already in use` | Another syslog daemon already uses the port. Give the agent another one, such as `OPSVORN_SYSLOG_PORT=1514`. |
| Messages from other machines never arrive | The agent answers its own machine only. Add `OPSVORN_LISTEN_HOST=0.0.0.0` and open the port in the firewall. |
| Times are off by whole hours | An RFC 3164 device sends local time without a zone. Send RFC 5424, add `show-timezone` (Cisco), or set the device to UTC. |
| Messages are joined together or split apart | The sender uses octet counting with a wrong length. Set `TCP_Framing="octet-counted"` in rsyslog, or use the default LF framing. |
| Gaps under heavy UDP load | UDP has no flow control. Use TCP for messages you can't lose. |

## The server's own listener

For development, the server can also receive syslog itself, over TCP, UDP and TLS. The variables are `OPSVORN_SYSLOG_*` in `apps/server/src/telemetry/shippers/config.ts`. Hosted workspaces are reachable over HTTPS only.

```sh
PORT=4005 pnpm --filter @opsvorn/server exec tsx scripts/dev-shippers.ts
```

This starts Opsvorn in memory with these syslog listeners:

- TCP and UDP on port 14005
- TLS on port 14205, with a temporary self-signed certificate

It also starts Graphite on port 14105.

The script first loads almost an hour of syslog history, then keeps sending live messages:

- rsyslog from a PostgreSQL server and an SSH bastion, over TCP
- nginx and a Cisco switch, over UDP
- an application over TLS, with an `[opsvorn …]` element

Sign in as `dev@example.com` / `opsvorn-dev-pass`.

| Variable | Effect |
|---|---|
| `SHIPPERS_SYSLOG_PORT` | Changes the TCP and UDP port |
| `SHIPPERS_TLS_PORT` | Changes the TLS port |
| `SHIPPERS_GRAPHITE_PORT` | Changes the Graphite port |
| `SHIPPERS_LIVE=0` | Stops sending live messages |
