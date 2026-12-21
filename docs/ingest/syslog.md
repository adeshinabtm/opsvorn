# Syslog

Opsvorn runs its own syslog listener. Servers running rsyslog or syslog-ng, and network devices such as routers, firewalls, hypervisors and storage arrays, send RFC 5424 or RFC 3164 messages over UDP, TCP or TLS. Each message becomes an Opsvorn log:

- severity sets the status
- APP-NAME sets the service
- HOSTNAME sets the host

Every sender also appears on **Infrastructure** as a host.

## Set up

### 1. Turn on the listener

The listener stays off until you set a port. Configure it with environment variables on the Opsvorn server:

| Variable | Default | Meaning |
|---|---|---|
| `VIGIL_SYSLOG_PORT` | off | Port for both TCP and UDP, e.g. `1514`. Ports below 1024 need root or `CAP_NET_BIND_SERVICE`. |
| `VIGIL_SYSLOG_HOST` | `127.0.0.1` | Address to bind. Use `0.0.0.0` to accept messages from other machines. |
| `VIGIL_SYSLOG_TLS_PORT` | off | TLS port, e.g. `6514` (RFC 5425) |
| `VIGIL_SYSLOG_TLS_CERT`, `VIGIL_SYSLOG_TLS_KEY` | | PEM certificate and key, given inline or as a file path. TLS needs both. |
| `VIGIL_SYSLOG_INGEST_KEY` | | Accept every message under this ingest key (see Authentication) |
| `VIGIL_SYSLOG_ALLOW_UNAUTHENTICATED` | `false` | Accept messages without a key on a non-loopback address |
| `VIGIL_SYSLOG_MAX_MESSAGE_BYTES` | `65536` | Longest message, from 480 B to 1 MiB. Longer messages are truncated. |
| `VIGIL_SYSLOG_MAX_CONNECTIONS` | `1000` | Maximum concurrent TCP and TLS connections |
| `VIGIL_SYSLOG_IDLE_TIMEOUT_SECONDS` | `600` | Close idle TCP connections after this many seconds (10 s to 1 day) |

You can enable TLS on its own, without `VIGIL_SYSLOG_PORT`. Bind problems, such as a port already in use or a bad certificate, are logged at startup. They are also reported by `GET /api/v1/telemetry/setup` and shown in the Syslog guide under **Data sources → Get started**.

```sh
VIGIL_SYSLOG_HOST=0.0.0.0 VIGIL_SYSLOG_PORT=1514 \
VIGIL_SYSLOG_TLS_PORT=6514 VIGIL_SYSLOG_TLS_CERT=/etc/vigil/syslog.crt VIGIL_SYSLOG_TLS_KEY=/etc/vigil/syslog.key \
pnpm start
```

### 2. Point your senders at Opsvorn

The Syslog guide in the app fills in these snippets with your host, your ports and an ingest key.

**rsyslog.** Save this as `/etc/rsyslog.d/60-vigil.conf`. The queue holds messages while Opsvorn is unreachable.

```
template(name="VigilFormat" type="string"
         string="<%PRI%>1 %TIMESTAMP:::date-rfc3339% %HOSTNAME% %APP-NAME% %PROCID% %MSGID% [vigil key=\"<VIGIL_INGEST_KEY>\"]%msg:::sp-if-no-1st-sp%%msg:::drop-last-lf%")

action(type="omfwd" target="opsvorn.example.com" port="1514" protocol="tcp" TCP_Framing="octet-counted"
       template="VigilFormat" queue.type="LinkedList" queue.size="100000" action.resumeRetryCount="-1")
```

To send over TLS:

1. Install `rsyslog-gnutls`.
2. Add `global(DefaultNetstreamDriverCAFile="/etc/ssl/certs/ca-certificates.crt")`.
3. Add these settings to the action:

   ```
   StreamDriver="gtls" StreamDriverMode="1" StreamDriverAuthMode="x509/name" StreamDriverPermittedPeers="opsvorn.example.com"
   ```

**syslog-ng.** Save this as `/etc/syslog-ng/conf.d/vigil.conf`. The system source is `s_src` on Debian and Ubuntu, and `s_sys` on RHEL.

```
rewrite r_vigil_key { set("<VIGIL_INGEST_KEY>" value(".SDATA.vigil@32473.key")); };

destination d_vigil {
  syslog("opsvorn.example.com" transport("tcp") port(1514));
  # TLS: syslog("opsvorn.example.com" transport("tls") port(6514)
  #        tls(ca-file("/etc/ssl/certs/ca-certificates.crt") peer-verify(required-trusted)));
};

log { source(s_src); rewrite(r_vigil_key); destination(d_vigil); };
```

**Devices.** Devices can't add a key to their messages. Set `VIGIL_SYSLOG_INGEST_KEY` on the Opsvorn server, or relay the messages through rsyslog.

```
! Cisco IOS / IOS-XE
logging host opsvorn.example.com transport tcp port 1514
logging trap informational
logging origin-id hostname
service timestamps log datetime msec localtime show-timezone

# Juniper Junos (RFC 5424)
set system syslog host opsvorn.example.com port 1514
set system syslog host opsvorn.example.com any notice
set system syslog host opsvorn.example.com structured-data

# VMware ESXi
esxcli system syslog config set --loghost='tcp://opsvorn.example.com:1514'
esxcli network firewall ruleset set --ruleset-id=syslog --enabled=true
esxcli system syslog reload
```

**Shell.** Useful for testing the listener.

```sh
printf '<14>1 %s %s demo - - [vigil key="<VIGIL_INGEST_KEY>"] Hello from the shell\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(hostname)" | nc -w1 opsvorn.example.com 1514
logger --server opsvorn.example.com --port 1514 --tcp --rfc5424 \
  --sd-id vigil@32473 --sd-param 'key="<VIGIL_INGEST_KEY>"' 'Hello from logger'
```

### 3. Check that messages arrive

- Open **Logs** and filter on `source:syslog`.
- Within a minute, each sender shows up on **Infrastructure**.
- Under **Data sources → Get started**, the Syslog guide is marked live and syslog appears in the volume counts.

## Reference

### Ports and transports

| Transport | Port | Framing |
|---|---|---|
| UDP | `VIGIL_SYSLOG_PORT` | One message per datagram. A datagram that holds several messages is split before each `\n<PRI>`. |
| TCP | `VIGIL_SYSLOG_PORT` | RFC 6587 octet counting (`<len> <msg>`), or messages ending in LF, CRLF or NUL. The framing is detected for each message, so a sender can mix them. |
| TLS | `VIGIL_SYSLOG_TLS_PORT` | Same as TCP, over TLS 1.2 or later (RFC 5425) |

### Authentication

The listener runs in one of three modes. The current mode is shown in the app guide and in `GET /api/v1/telemetry/setup`.

| Mode | When it applies | Behaviour |
|---|---|---|
| `listener-key` | `VIGIL_SYSLOG_INGEST_KEY` is set | Every message is accepted under that key. The key is checked at startup. Best for devices. |
| `open` | The bind address is loopback, or `VIGIL_SYSLOG_ALLOW_UNAUTHENTICATED=true` | No key is needed. Keep the port on a private network. |
| `message-key` | Neither of the above | See below. |

In `message-key` mode, each message must carry an ingest key in one of these ways:

- as structured data, `[vigil key="vgi_…"]` (any `vigil@<number>` SD-ID also works)
- in RFC 3164 messages, as `vgi_…` and a space at the start of the message text

Messages without a valid key are dropped. The server logs a warning about them at most once a minute. The key is removed before the message is stored.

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
| service | APP-NAME (the tag, in RFC 3164), unless `[vigil service="…"]` is set |
| env | `[vigil env="…"]` |
| host | HOSTNAME, or the sender's IP address if there is none |
| timestamp | TIMESTAMP, or the time the message was received if there is none |
| source | `syslog` |
| tags | `facility` (e.g. `local0`), plus any tags from `[vigil tags="team:core,pci"]` |
| trace and span ids | JSON `trace_id` and `span_id` in the message |
| attributes | `syslog.facility`, `syslog.severity`, `syslog.procid`, `syslog.msgid`, `syslog.sender` (the peer IP) and `syslog.device_time`. Every SD parameter is kept as `syslog.sd.<sd-id>.<param>`. Cisco messages also get `cisco.sequence`, `cisco.facility`, `cisco.severity` and `cisco.mnemonic`. |

**Dropped:**

- the `vigil` SD element (its key, service, env and tags are applied, not stored)
- the syslog VERSION field

**Timestamps.**

- **Zone.** RFC 3164 timestamps usually have no zone. Opsvorn reads them in the Opsvorn server's local time zone, unless the device adds a zone name such as `UTC` or `CEST`. `IST` and `AET` are ambiguous, so they are also read as local time.
- **Year.** When the year is missing, Opsvorn assumes the current year. Exceptions:
  - A time more than a day in the future means last year (e.g. `Dec 31` received on January 1).
  - A January 1 time received on December 31 means next year (a device clock slightly ahead).
- **Old clocks.** A device whose clock is behind the log retention period would otherwise lose every message. For those messages, Opsvorn uses the time it received them and keeps the original in `syslog.device_time`.

### Limits and back-pressure

- Messages are written in batches of up to 1,000, at least once a second.
- When 20,000 messages are waiting to be written, Opsvorn stops reading TCP and TLS connections until the backlog falls below 5,000. Senders queue the messages on their side.
- A single connection is paused when it has 5,000 messages waiting.
- UDP datagrams that arrive while the backlog is full are dropped, because UDP has no flow control. Use TCP for messages you can't lose.
- If storage fails, up to 50,000 messages are kept and retried.
- Messages longer than `VIGIL_SYSLOG_MAX_MESSAGE_BYTES` are truncated.
- Connections beyond `VIGIL_SYSLOG_MAX_CONNECTIONS` are refused.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Nothing arrives, and the server log says `dropped N messages without a valid ingest key` | The listener is in `message-key` mode. Add `[vigil key="…"]` to the messages, or set `VIGIL_SYSLOG_INGEST_KEY`. |
| `port 514 is already in use` or `permission denied` | Another syslog daemon already uses the port, or the port is below 1024. Use 1514, or grant `CAP_NET_BIND_SERVICE`. |
| Messages from other machines never arrive | `VIGIL_SYSLOG_HOST` is still `127.0.0.1`. Bind to `0.0.0.0` and open the port in the firewall. |
| Times are off by whole hours | An RFC 3164 device sends local time without a zone, and the Opsvorn server is in a different zone. Send RFC 5424, add `show-timezone` (Cisco), or run Opsvorn in the device's time zone. |
| Messages are joined together or split apart | The sender uses octet counting with a wrong length. Set `TCP_Framing="octet-counted"` in rsyslog, or use the default LF framing. |
| TLS handshakes fail | The sender doesn't trust the certificate, or the name doesn't match. Give the sender the CA that signed `VIGIL_SYSLOG_TLS_CERT`. |
| Gaps under heavy UDP load | UDP datagrams are dropped while the write queue is full. Switch to TCP. |

### Measured throughput

One TCP connection sent 20,000 newline-framed RFC 5424 messages at **2,297 messages/s**, measured end to end into the log store. The limit comes from the log write path, not the parser.

This ran with the in-memory store on an Apple M1 Pro with 8 cores, while about 30 other build agents were running (load average 40 to 54). Treat the figure as a lower bound.

### What was tested

- **Tested against Opsvorn:**
  - Node `net`, `dgram` and `tls` clients, and the `syslog-client` npm package
  - RFC 5424 and RFC 3164, every framing, TLS and all three authentication modes
  - the batcher's back-pressure watermarks and retry buffer (shared with Graphite), with small limits and a simulated storage outage
  - Cisco, Junos and ESXi message formats
- **Not run against Opsvorn (expected to work):** the rsyslog, syslog-ng and device configurations above. They follow the vendors' documentation.

## Try it locally

```sh
PORT=4005 pnpm --filter @vigil/server exec tsx scripts/dev-shippers.ts
```

This starts Opsvorn in memory with these syslog listeners:

- TCP and UDP on port 14005
- TLS on port 14205, with a temporary self-signed certificate

It also starts Graphite on port 14105.

The script first loads almost an hour of syslog history, then keeps sending live messages:

- rsyslog from a PostgreSQL server and an SSH bastion, over TCP
- nginx and a Cisco switch, over UDP
- an application over TLS, with a `[vigil …]` element

Sign in as `dev@example.com` / `vigil-dev-pass`.

| Variable | Effect |
|---|---|
| `SHIPPERS_SYSLOG_PORT` | Changes the TCP and UDP port |
| `SHIPPERS_TLS_PORT` | Changes the TLS port |
| `SHIPPERS_GRAPHITE_PORT` | Changes the Graphite port |
| `SHIPPERS_LIVE=0` | Stops sending live messages |
