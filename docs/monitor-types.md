# Monitor types

Opsvorn checks websites, APIs, certificates, networks, mail servers, databases, brokers, directories,
devices, containers and game servers, and alerts on the telemetry you send it. Every type is picked
from one searchable list in **Monitors → New monitor**, each with its own editor and a **Test now**
button that runs the check once, without saving, and shows exactly what it saw.

| Piece | Where |
| --- | --- |
| Protocol specs: fields, defaults, validation, help text and Kuma mapping. One table drives the editors, the server's zod schemas, secret masking and this reference (shared with the web UI as `@shared/protocols`) | `apps/server/src/shared/protocols.ts` |
| HTTP, TCP, DNS, ping and TLS checks | `apps/server/src/checks/http.ts`, `network.ts` |
| Protocol checks (one file per family) and the DNS wire client | `apps/server/src/checks/protocols/` |
| Config validation and dispatch (`validateConfig`, `runCheck`) | `apps/server/src/checks/index.ts` |
| Uptime Kuma backup conversion | `apps/server/src/shared/kuma.ts`, used by `POST /api/v1/monitors/import` |
| Type picker and editors | `apps/web/src/pages/monitors/MonitorForm.tsx`, `editors.tsx` |
| Tests (fake servers for every protocol live in `checks-fakes*.ts`) | `apps/server/test/checks-*.test.ts` |
| Dev data: one monitor per protocol against local fakes | `apps/server/scripts/dev-checks.ts` (`pnpm --filter @opsvorn/server exec tsx scripts/dev-checks.ts`, port 4018) |

## Types at a glance

| Group | Types |
| --- | --- |
| Web | HTTP(S), TLS certificate, gRPC health, WebSocket |
| Synthetics | API test (multi-step), Browser (real Chromium), Mobile app (Android/iOS through Appium) |
| Network | TCP port, DNS, Ping, UDP, NTP |
| Email | SMTP, IMAP, POP3 |
| Data stores | PostgreSQL, MySQL / MariaDB, SQL Server, MongoDB, Redis |
| Messaging | Kafka, RabbitMQ (AMQP), MQTT |
| Infrastructure | Heartbeat (push), SSH, FTP, LDAP, SNMP, RADIUS, Docker container, Steam game server, Minecraft server |
| Telemetry | Metric, Log, APM, Error tracking, Composite (see [telemetry monitors](telemetry/monitors.md)) |

The picker searches labels, descriptions, groups and type keys, and also Uptime Kuma type names
(`sqlserver`, `kafka-producer`, `grpc-keyword` and so on), so a Kuma user finds the equivalent.

## Settings every check shares

| Setting | API field | Notes |
| --- | --- | --- |
| Interval | `intervalSeconds` | 1 s to 24 h |
| Timeout | `timeoutMs` | 500 ms to 5 min. Each protocol check spends it across connect, handshake and query. |
| Retries before alerting | `failureThreshold` | Consecutive failures before the monitor goes down (1 to 100) |
| Retry interval | `retryIntervalSeconds` | Faster checks while a failure is being confirmed |
| Recovery | `recoveryThreshold` | Consecutive successes before it is up again |
| Slow response | `degradedThresholdMs` | Above this latency the monitor is degraded rather than up |
| Locations | `locations` | Built-in location and/or runners; see the runner docs |
| Depends on | `dependsOn` | While a monitor this one depends on is down, its own failures do not alert ("down because of …") |
| Notifications | `channelIds`, `renotifyMinutes` | Channels to notify and how often to repeat while down |
| Severity, tags, runbook | `severity`, `tags`, `runbookUrl` | Carried on alerts and incidents |

## What a check reports

A run returns a status, latency, a one-line message and **details**: connection timings, the TLS
certificate when one was used, and for protocol checks a **result document** (the facts the check
established, such as `serverVersion`, `stratum` or `rows`) and a **transcript** of the protocol
exchange with secrets left out. The run history and **Test now** show all of them.

Every protocol check accepts **assertions** on its result document: a JSONPath such as `$.offsetMs`
or `$.rows[0].count`, an operator (`eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `contains`,
`not_contains`, `exists`, `not_exists`, `matches`) and a target. Numbers compare numerically.
Each protocol section below lists its result keys.

### Response-time percentiles

Monitor detail shows the 24-hour average and p95 with p50 and p99 beneath, and the Performance
chart lists p50, p95, p99 and max for the selected range (1 hour to 30 days). The percentiles are
computed over every check in the window, not averaged per chart bucket, so a short spike moves p99
the way it should. Failed checks count with the latency they recorded (usually the time until the
timeout or refusal). The same numbers are in the API: `latency24h` on `GET /monitors/:id` and
`latency` (`samples`, `min`, `avg`, `p50`, `p95`, `p99`, `max`) on
`GET /monitors/:id/timeseries?range=7d`.

### Secrets

Passwords, tokens, community strings, private keys and connection secrets are fields of kind
`secret` in the specs. Viewers get them as `••••••••` from the API and in YAML exports; responders
and admins, who can edit monitors, get the stored values. Sending the mask back on update keeps the
stored value. HTTP `Authorization`, `Cookie` and `Proxy-Authorization` headers, proxy, OAuth2 and
client-certificate secrets are masked the same way. In the editor, secret inputs start hidden and a
saved client-certificate private key shows only its PEM type until you choose Show or Replace.

## HTTP(S)

`http` monitors send one request and check the response.

| Option | Config | Notes |
| --- | --- | --- |
| Method, headers, body | `method`, `headers`, `body` | |
| Body encoding | `bodyEncoding` | `json`, `form`, `xml` or `text`. Sets `Content-Type` unless a header does. Without it a JSON-looking body is sent as JSON. |
| Accepted status codes | `expectedStatus` | `200-299` (default), or a list such as `200,201,301-302` |
| Keyword | `keyword`, `keywordInvert` | The body must (or must not) contain the text |
| Assertions | `assertions` | On status, headers, body text, JSON (JSONPath), response time and certificate days |
| Redirects | `followRedirects`, `maxRedirects` | Follows up to 10 by default. `Authorization`, `Cookie` and `Proxy-Authorization` are dropped when a redirect leaves the original origin. |
| Basic auth | `basicAuth` | |
| OAuth2 client credentials | `oauth2` | `tokenUrl`, `clientId`, `clientSecret`, optional `scope` and `audience`; `authStyle` `basic` (default) or `body`. The token is cached until it expires and refetched after a 401. |
| Client certificate (mTLS) | `mtls` | PEM `cert`, `key`, optional `ca` and `passphrase` |
| Proxy | `proxy` | `http://`, `https://` (CONNECT) or `socks5://`/`socks5h://` URL with optional credentials |
| Ignore TLS errors | `ignoreTls` | The certificate is still recorded |

## DNS

`dns` monitors resolve a name and compare the answer.

| Option | Config | Notes |
| --- | --- | --- |
| Name and record type | `hostname`, `recordType` | A, AAAA, CNAME, MX, TXT, NS, SRV, CAA, SOA, PTR, NAPTR, DS, DNSKEY, TLSA, HTTPS, SVCB, SSHFP, ANY |
| Transport | `transport` | `system` (the OS resolver library), `udp`, `tcp` or `doh`. Types the OS library cannot resolve use `udp`. UDP answers that are truncated are retried over TCP. |
| Resolver | `resolver`, `port` | Comma-separated resolver IPs (`host` or `host:port`), port 53 by default |
| DNS over HTTPS | `dohUrl` | RFC 8484 endpoint such as `https://cloudflare-dns.com/dns-query` |
| Expected answer | `expected` | Comma-separated values that must all be in the answer |
| DNSSEC | `dnssec` | The resolver must mark the answer as authenticated (the AD flag). Opsvorn trusts the resolver's validation; use a validating resolver you trust over a path you trust (DoH, or a local resolver). |

## Protocol reference

Generated from `shared/protocols.ts`. Each type also accepts the assertions described above.

### Web

#### gRPC health (`grpc`)

Calls grpc.health.v1.Health/Check over HTTP/2 (h2c, or h2 with TLS) for the given service and expects SERVING. Leave the service empty to ask about the whole server. Fails on connection errors, a non-zero grpc-status (for example UNIMPLEMENTED when the server has no health service) or any other serving status.

Default port: 50051, 443 (with TLS).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Service | `service` | text |  | e.g. payments.v1.Payments |
| Use TLS | `tls` | boolean |  |  |
| :authority override | `authority` | text |  | Advanced. |
| Metadata | `metadata` | keyvalue |  | Advanced. Sent as request headers, e.g. authorization: Bearer … |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.status`, `$.grpcStatus`, `$.grpcMessage`, `$.alpn`. Imported from Uptime Kuma `grpc-keyword` monitors.

#### WebSocket (`websocket`)

Opens the URL with an HTTP Upgrade and verifies the 101 response and Sec-WebSocket-Accept. If a message is set it is sent once the socket is open; if an expected text is set, a frame containing it must arrive before the timeout. The socket is closed cleanly afterwards.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| URL | `url` | url |  | Required. |
| Send after connect | `send` | textarea |  | Optional text frame |
| Expect a message containing | `expect` | text |  |  |
| Subprotocol | `subprotocol` | text |  | Advanced. |
| Headers | `headers` | keyvalue |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.messages`, `$.firstMessage`, `$.subprotocol`, `$.closeCode`. Imported from Uptime Kuma `websocket-upgrade` monitors.

### Network

#### UDP (`udp`)

Sends the payload (text, or hex bytes) to the port and waits for a reply. With "Expect a reply" off, the check passes unless the host answers with ICMP port unreachable before the timeout. An expected value must appear in the reply (as text, or as hex when the payload format is hex).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Required. Range 1–65535. |
| Payload | `payload` | textarea |  |  |
| Payload format | `payloadFormat` | select | `text` | One of `text`, `hex`. |
| Expect a reply | `expectReply` | boolean | `true` |  |
| Reply contains | `expect` | text |  |  |

Result document: `$.reply`, `$.replyHex`, `$.bytes`.

#### NTP (`ntp`)

Sends an SNTPv4 client request and computes the clock offset and round-trip delay from the four timestamps. Fails on a kiss-of-death reply, an unsynchronised server (leap indicator 3), a stratum above the limit or an offset beyond the threshold.

Default port: 123.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Max clock offset | `maxOffsetMs` | number | `500` | Range 1–3600000 ms. |
| Max stratum | `maxStratum` | number | `15` | Advanced. Range 1–15. |

Result document: `$.offsetMs`, `$.delayMs`, `$.stratum`, `$.refId`, `$.leap`, `$.version`.

### Email

#### SMTP (`smtp`)

Reads the 220 banner, sends EHLO and lists the extensions. With STARTTLS the upgrade is mandatory; implicit TLS connects with TLS first (port 465). With credentials, AUTH PLAIN (or LOGIN) must succeed. The session ends with QUIT; no mail is sent.

Default port: 25 (Plain text), 465 (Implicit TLS), 587 (STARTTLS).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Security | `security` | select | `starttls` | Ports: 465 implicit TLS, 587 or 25 STARTTLS One of `tls`, `starttls`, `none`. |
| EHLO name | `ehloName` | text |  | Advanced. |
| Username | `username` | text |  | Advanced. |
| Password | `password` | secret |  | Advanced. Secret: masked in the API and exports. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.banner`, `$.extensions`, `$.auth`, `$.tlsProtocol`, `$.cipher`. Imported from Uptime Kuma `smtp` monitors.

#### IMAP (`imap`)

Reads the greeting and CAPABILITY list, upgrades with STARTTLS when asked (implicit TLS uses port 993) and, with credentials, logs in and optionally examines a mailbox to report its message count. Ends with LOGOUT.

Default port: 993 (Implicit TLS), 143 (STARTTLS, Plain text).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Security | `security` | select | `tls` | Ports: 993 implicit TLS, 143 STARTTLS One of `tls`, `starttls`, `none`. |
| Username | `username` | text |  | Advanced. |
| Password | `password` | secret |  | Advanced. Secret: masked in the API and exports. |
| Mailbox to examine | `mailbox` | text |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.greeting`, `$.capabilities`, `$.messages`, `$.tlsProtocol`.

#### POP3 (`pop3`)

Reads the +OK greeting and CAPA list, upgrades with STLS when asked (implicit TLS uses port 995) and, with credentials, logs in and reports STAT (message count and size). Ends with QUIT.

Default port: 995 (Implicit TLS), 110 (STARTTLS, Plain text).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Security | `security` | select | `tls` | Ports: 995 implicit TLS, 110 STLS One of `tls`, `starttls`, `none`. |
| Username | `username` | text |  | Advanced. |
| Password | `password` | secret |  | Advanced. Secret: masked in the API and exports. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.greeting`, `$.capabilities`, `$.messages`, `$.sizeBytes`, `$.tlsProtocol`.

### Data stores

#### PostgreSQL (`postgres`)

Connects with the PostgreSQL protocol (optional TLS), authenticates (password, MD5 or SCRAM), runs the query and compares the first column of the first row. Use a read-only role; the query runs with a statement timeout equal to the check timeout.

Default port: 5432.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Database | `database` | text |  |  |
| Username | `username` | text |  |  |
| Password | `password` | secret |  | Secret: masked in the API and exports. |
| Query | `query` | textarea | `SELECT 1` |  |
| Expect the first value to | `condition` | select | `exists` | One of `exists`, `eq`, `neq`, `contains`, `not_contains`, `matches`, `gt`, `gte`, `lt`, `lte`. |
| Expected value | `expected` | text |  |  |
| TLS | `ssl` | select | `disable` | Advanced. One of `disable`, `require`, `verify`. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.value`, `$.rows`, `$.version`. Imported from Uptime Kuma `postgres` monitors.

#### MySQL / MariaDB (`mysql`)

Reads the server handshake (version), logs in with mysql_native_password or caching_sha2_password (optional TLS), runs the query and compares the first column of the first row. Ends with COM_QUIT.

Default port: 3306.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Database | `database` | text |  |  |
| Username | `username` | text |  |  |
| Password | `password` | secret |  | Secret: masked in the API and exports. |
| Query | `query` | textarea | `SELECT 1` |  |
| Expect the first value to | `condition` | select | `exists` | One of `exists`, `eq`, `neq`, `contains`, `not_contains`, `matches`, `gt`, `gte`, `lt`, `lte`. |
| Expected value | `expected` | text |  |  |
| Use TLS | `tls` | boolean |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.value`, `$.rows`, `$.version`, `$.authPlugin`, `$.connectionId`. Imported from Uptime Kuma `mysql` monitors.

#### SQL Server (`mssql`)

Sends a TDS PRELOGIN and reads the server version and encryption mode. Optionally requires the server to support encryption. Authentication and queries are not attempted.

Default port: 1433.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Require encryption support | `requireEncryption` | boolean | `false` |  |

Result document: `$.version`, `$.encryption`. Imported from Uptime Kuma `sqlserver` monitors.

#### MongoDB (`mongodb`)

Sends hello and buildInfo over OP_MSG (optional TLS), authenticates with SCRAM-SHA-256 when credentials are set, then runs ping. Fails on errors, or when "Require primary" is on and the node is not a writable primary.

Default port: 27017.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Username | `username` | text |  |  |
| Password | `password` | secret |  | Secret: masked in the API and exports. |
| Auth database | `authSource` | text |  |  |
| Require writable primary | `requirePrimary` | boolean |  |  |
| Use TLS | `tls` | boolean |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.version`, `$.primary`, `$.secondary`, `$.setName`, `$.maxWireVersion`. Imported from Uptime Kuma `mongodb` monitors.

#### Redis (`redis`)

Authenticates when a password is set (ACL user optional), expects PONG, reads INFO (version, role, clients, memory) and optionally reads a key and compares its value. Works with Redis, Valkey, KeyDB and Dragonfly.

Default port: 6379.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Username | `username` | text |  |  |
| Password | `password` | secret |  | Secret: masked in the API and exports. |
| DB index | `database` | number |  | Range 0–255. |
| Key to read | `key` | text |  |  |
| Expect the key to | `condition` | select | `exists` | One of `exists`, `eq`, `neq`, `contains`, `not_contains`, `matches`, `gt`, `gte`, `lt`, `lte`. |
| Expected value | `expected` | text |  |  |
| Use TLS | `tls` | boolean |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |

Result document: `$.version`, `$.role`, `$.connectedClients`, `$.usedMemory`, `$.uptimeSeconds`, `$.value`. Imported from Uptime Kuma `redis` monitors.

### Messaging

#### Kafka (`kafka`)

Connects to the first reachable bootstrap broker, negotiates ApiVersions, authenticates with SASL when configured and fetches cluster metadata. With a topic, it must exist and every partition must have a leader.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Bootstrap brokers | `brokers` | text |  | Required. |
| Topic that must be healthy | `topic` | text |  |  |
| Use TLS | `tls` | boolean |  |  |
| SASL | `sasl` | select | `none` | Advanced. One of `none`, `plain`, `scram-sha-256`, `scram-sha-512`. |
| Username | `username` | text |  | Advanced. |
| Password | `password` | secret |  | Advanced. Secret: masked in the API and exports. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |

Result document: `$.brokers`, `$.controllerId`, `$.topics`, `$.partitions`, `$.apiVersions`. Imported from Uptime Kuma `kafka-producer` monitors.

#### RabbitMQ (AMQP) (`rabbitmq`)

Performs the AMQP 0-9-1 handshake (PLAIN login, tune, open the virtual host) and closes cleanly. With a queue, it is declared passively to read its depth and consumer count; set a maximum depth to fail on a backlog.

Default port: 5672, 5671 (with TLS).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Username | `username` | text |  |  |
| Password | `password` | secret |  | Secret: masked in the API and exports. |
| Virtual host | `vhost` | text |  |  |
| Queue | `queue` | text |  |  |
| Max ready messages | `maxMessages` | number |  | Range 0–. |
| Use TLS | `tls` | boolean |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.product`, `$.version`, `$.clusterName`, `$.messages`, `$.consumers`. Imported from Uptime Kuma `rabbitmq` monitors.

#### MQTT (`mqtt`)

Connects with MQTT 3.1.1 and expects CONNACK accepted. With a topic it subscribes; when a payload is set it is published to the topic (a broker round trip), and when an expected text is set, a message containing it must arrive before the timeout (retained messages count).

Default port: 1883, 8883 (with TLS).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Username | `username` | text |  |  |
| Password | `password` | secret |  | Secret: masked in the API and exports. |
| Topic | `topic` | text |  |  |
| Expect a message containing | `expect` | text |  |  |
| Publish to the topic first | `publish` | text |  | Only for topics without wildcards |
| Client ID | `clientId` | text |  | Advanced. |
| Use TLS | `tls` | boolean |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.messages`, `$.lastMessage`, `$.lastTopic`, `$.sessionPresent`. Imported from Uptime Kuma `mqtt` monitors.

### Infrastructure

#### SSH (`ssh`)

Reads the SSH identification banner and runs a key exchange (curve25519) to obtain the host key, verifying the server signature over the exchange hash. Optionally the banner must contain a text and the host key must match a pinned SHA256 fingerprint (as printed by ssh-keygen -lf). No login is attempted.

Default port: 22.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Banner contains | `expectBanner` | text |  |  |
| Pinned host key | `fingerprint` | text |  |  |

Result document: `$.banner`, `$.software`, `$.hostKeyType`, `$.fingerprint`, `$.kex`.

#### FTP (`ftp`)

Reads the 220 banner and FEAT list, optionally upgrades with AUTH TLS (explicit) or connects with TLS (implicit, port 990), and with credentials logs in and reports SYST and the working directory. Ends with QUIT; no data connection is opened.

Default port: 21 (Plain text, Explicit TLS), 990 (Implicit TLS).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Security | `security` | select | `none` | Explicit TLS fails if the server does not support AUTH TLS One of `none`, `explicit`, `implicit`. |
| Username | `username` | text |  | Advanced. |
| Password | `password` | secret |  | Advanced. Secret: masked in the API and exports. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.banner`, `$.features`, `$.system`, `$.cwd`, `$.tlsProtocol`.

#### LDAP (`ldap`)

Connects over LDAP, StartTLS or LDAPS, performs a simple bind (anonymous when no DN is set) and reads the root DSE for the vendor, version and naming contexts. Fails on any non-success result code, e.g. invalidCredentials (49).

Default port: 389 (Plain LDAP, StartTLS), 636 (LDAPS).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Security | `security` | select | `none` | Ports: 389 plain or StartTLS, 636 LDAPS One of `none`, `starttls`, `ldaps`. |
| Bind DN | `bindDn` | text |  |  |
| Password | `password` | secret |  | Secret: masked in the API and exports. |
| Entry that must exist | `baseDn` | text |  | Advanced. |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |
| Fail when certificate expires within | `minDaysRemaining` | number |  | Advanced. Only applies when the connection uses TLS. Range 0–3650 days. |

Result document: `$.vendor`, `$.version`, `$.namingContexts`, `$.boundAs`, `$.resultCode`.

#### SNMP (`snmp`)

Sends an SNMP GET for one OID with the community string and compares the returned value. Fails on timeouts (wrong community strings are usually silently dropped), error-status replies and noSuchObject/noSuchInstance.

Default port: 161.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| OID | `oid` | text | `1.3.6.1.2.1.1.3.0` | Required. 1.3.6.1.2.1.1.3.0 is sysUpTime |
| Version | `version` | select | `2c` | One of `2c`, `1`. |
| Community | `community` | secret | `public` | Secret: masked in the API and exports. |
| Expect the value to | `condition` | select | `exists` | One of `exists`, `eq`, `neq`, `contains`, `not_contains`, `matches`, `gt`, `gte`, `lt`, `lte`. |
| Expected value | `expected` | text |  |  |

Result document: `$.oid`, `$.type`, `$.value`. Imported from Uptime Kuma `snmp` monitors.

#### RADIUS (`radius`)

Sends an Access-Request (PAP, with Message-Authenticator) and expects Access-Accept. The reply authenticator is verified with the shared secret, so a wrong secret fails even when the server answers. Access-Reject fails the check.

Default port: 1812.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Shared secret | `secret` | secret |  | Required. Secret: masked in the API and exports. |
| Username | `username` | text |  | Required. |
| Password | `password` | secret |  | Required. Secret: masked in the API and exports. |
| NAS-Identifier | `nasIdentifier` | text |  | Advanced. |
| Called-Station-Id | `calledStationId` | text |  | Advanced. |
| Calling-Station-Id | `callingStationId` | text |  | Advanced. |

Result document: `$.code`, `$.replyMessage`. Imported from Uptime Kuma `radius` monitors.

#### Docker container (`docker`)

Inspects the container through the Docker Engine API (a unix socket or http(s)://host:2375) and passes when it is running, not restarting or paused, and healthy when it has a health check.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Container | `container` | text |  | Required. |
| Docker endpoint | `endpoint` | text | `unix:///var/run/docker.sock` |  |
| Require a healthy health check | `requireHealthy` | boolean | `true` |  |
| Accept invalid certificates | `ignoreTls` | boolean |  | Advanced. Skip certificate verification (self-signed, expired or wrong host). The certificate is still reported. |

Result document: `$.state`, `$.health`, `$.image`, `$.restartCount`, `$.startedAt`, `$.exitCode`. Imported from Uptime Kuma `docker` monitors.

#### Steam game server (`steam`)

Sends the Source engine A2S_INFO query (answering the challenge when asked) and reports the server name, map, game, player counts and version. Fails without a reply or when fewer players than the minimum are online.

Default port: 27015.

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Min players | `minPlayers` | number |  | Advanced. Range 0–. |

Result document: `$.name`, `$.map`, `$.game`, `$.players`, `$.maxPlayers`, `$.bots`, `$.version`, `$.vac`. Imported from Uptime Kuma `steam` monitors.

#### Minecraft server (`minecraft`)

Java edition: the server list ping over TCP (handshake, status, ping/pong). Bedrock edition: a RakNet unconnected ping over UDP. Reports version, players and the MOTD; fails without a valid reply or below the minimum player count.

Default port: 25565 (Java), 19132 (Bedrock).

| Field | Key | Type | Default | Notes |
| --- | --- | --- | --- | --- |
| Host | `host` | host |  | Required. |
| Port | `port` | port |  | Range 1–65535. |
| Edition | `edition` | select | `java` | One of `java`, `bedrock`. |
| Min players | `minPlayers` | number |  | Advanced. Range 0–. |

Result document: `$.version`, `$.protocol`, `$.players`, `$.maxPlayers`, `$.motd`. Imported from Uptime Kuma `gamedig` monitors.

## API

Everything in the UI is available over the API with an API key (`Authorization: Bearer vgl_…`).

Create a PostgreSQL monitor:

```sh
curl -s https://opsvorn.example.com/api/v1/monitors \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "name": "Orders DB",
    "type": "postgres",
    "intervalSeconds": 60,
    "config": {
      "host": "db.internal", "database": "orders", "username": "monitor", "password": "…",
      "query": "select count(*) as pending from orders where status = '\''pending'\''",
      "assertions": [{ "source": "json", "property": "$.rows[0].pending", "operator": "lt", "target": 500 }]
    }
  }'
```

Run a check once without saving it (what **Test now** does):

```sh
curl -s https://opsvorn.example.com/api/v1/monitors/test \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' \
  -d '{ "type": "smtp", "config": { "host": "mail.example.com", "security": "starttls" } }'
```

Read response-time percentiles for the last 7 days:

```sh
curl -s "https://opsvorn.example.com/api/v1/monitors/$MONITOR_ID/timeseries?range=7d" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" | jq .latency
# { "samples": 10080, "min": 38, "avg": 61.2, "p50": 55, "p95": 112, "p99": 240.3, "max": 1873 }
```

Import an Uptime Kuma backup (preview first with `"dryRun": true`):

```sh
jq -Rs '{ yaml: ., dryRun: true }' kuma-backup.json | curl -s https://opsvorn.example.com/api/v1/monitors/import \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' -d @-
```

### Example: a multi-step API test

It signs in, keeps the token and uses it in the next request. A `{{name}}` is replaced by a variable or by a value that an earlier step extracted.

```json
{
  "name": "Checkout API",
  "type": "api",
  "intervalSeconds": 300,
  "locations": ["local", "eu-west"],
  "minFailingLocations": 2,
  "config": {
    "variables": { "base": "https://api.example.com" },
    "steps": [
      {
        "name": "login",
        "method": "POST",
        "url": "{{base}}/login",
        "headers": { "content-type": "application/json" },
        "body": "{\"user\":\"synthetic\",\"password\":\"{{password}}\"}",
        "assertions": [{ "source": "status", "operator": "eq", "target": 200 }],
        "extract": [{ "name": "token", "source": "json", "path": "$.token" }]
      },
      {
        "name": "cart",
        "method": "GET",
        "url": "{{base}}/cart",
        "headers": { "authorization": "Bearer {{token}}" },
        "assertions": [
          { "source": "json", "property": "$.items.length", "operator": "gte", "target": 1 },
          { "source": "latency", "operator": "lt", "target": 800 }
        ]
      }
    ]
  }
}
```

An assertion is `{ source, property?, operator, target? }`. `source` is `status`, `header`, `body`, `json` or `latency`. `operator` is `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `contains`, `not_contains`, `matches`, `exists` or `not_exists`.

### Example: a browser journey

```json
{
  "name": "Sign-in journey",
  "type": "browser",
  "intervalSeconds": 600,
  "config": {
    "screenshot": "on_failure",
    "steps": [
      { "action": "goto", "value": "https://app.example.com/login" },
      { "action": "fill", "selector": "#email", "value": "synthetic@example.com" },
      { "action": "fill", "selector": "#password", "value": "{{password}}" },
      { "action": "click", "selector": "button[type=submit]" },
      { "action": "assert_url", "value": "/dashboard" },
      { "action": "assert_visible", "selector": "[data-test=welcome]" }
    ]
  }
}
```

`config.script` replaces the steps with the body of an async function that receives `page`, `context`, `step(name, fn)`, `assert(condition, message)` and `vars`. Only admins can save scripts, because a script runs any code on the machine that does the check.

## Heartbeats for scheduled jobs

A heartbeat turns monitoring around: the job calls Opsvorn, and the monitor goes down when the call doesn't come. Create a **Heartbeat** monitor, set how often the job runs and how late it may be, and copy the address from its page.

```bash
# At the end of the job
curl -fsS https://opsvorn.example.com/api/v1/hb/<token>
```

Report the start as well to see how long each run takes, and report a failure so that you don't have to wait for the deadline:

```bash
URL=https://opsvorn.example.com/api/v1/hb/<token>
curl -fsS "$URL/start"
if ./backup.sh; then curl -fsS "$URL"; else curl -fsS --data-urlencode "msg=backup failed" "$URL/fail"; fi
```

- `msg` adds a message and `ms` a duration in milliseconds.
- A new heartbeat stays **pending** until its first call, so it can't page you before the job is connected.
- Addresses in Uptime Kuma's form work too: `/api/push/<token>?status=up&msg=OK&ping=12`.

## Importing from Uptime Kuma

In Uptime Kuma, open **Settings → Backup → Export** and download the JSON file. In Opsvorn, open
**Monitors → Import**, upload the file (or paste it) and press **Preview**. The preview lists each
Kuma monitor with the Opsvorn type it becomes and any notes, the notifications and what happens to
them, and anything that was not imported and why. **Import** applies it. Importing the same backup
again updates the monitors it created (monitors are matched by name).

| Kuma type | Opsvorn type | Notes |
| --- | --- | --- |
| `http`, `keyword` | HTTP(S) | Method, headers, body and encoding, accepted codes, redirects, ignore TLS, basic auth, OAuth2 client credentials, mTLS and proxies carry over. `keyword` becomes the keyword option (inverted when Kuma inverted it). |
| `json-query` | HTTP(S) | A simple JSONata path (`data.status`, `items[0].id`) becomes a JSON assertion with the same operator. Other JSONata expressions are left out, with a note. |
| `port` | TCP port | |
| `ping`, `tailscale-ping` | Ping | Tailscale pings run as direct pings |
| `dns` | DNS | Record type, first resolver and port |
| `push` | Heartbeat | Point the job at the new heartbeat URL: Kuma push tokens are not reused |
| `docker` | Docker container | Kuma backups have no Docker hosts: the endpoint defaults to the local socket |
| `grpc-keyword` | gRPC health | Runs the standard health check instead of calling a method |
| `mqtt` | MQTT | `mqtt://` and `mqtts://` brokers. WebSocket brokers are skipped. |
| `sqlserver` | SQL Server | Host, port and encryption from the ADO.NET connection string |
| `postgres`, `mysql`, `mongodb`, `redis` | PostgreSQL, MySQL, MongoDB, Redis | Parsed from the connection string, including SSL modes and `rediss://`. `mongodb+srv://` is skipped. |
| `radius` | RADIUS | |
| `snmp` | SNMP | v1 and v2c. The condition and expected value carry over. v3 is skipped. |
| `smtp` | SMTP | |
| `websocket-upgrade` | WebSocket | |
| `rabbitmq` | RabbitMQ (AMQP) | Host from the first management URL; Opsvorn logs in over AMQP |
| `kafka-producer` | Kafka | Checks metadata and the topic instead of producing a message. PLAIN and SCRAM SASL carry over. |
| `steam` | Steam game server | |
| `gamedig` | Minecraft server | Minecraft Java and Bedrock only; other games are skipped |
| `real-browser` | Browser | A one-step journey that opens the URL |
| `group` | (tag) | Groups become a tag on the monitors inside them |
| `manual` and anything else | (skipped) | Listed in the preview with the reason |

Scheduling carries over: interval, timeout, retries (`maxretries` + 1 failures before alerting),
retry interval, resend interval (as a renotify period), tags (`name:value`) and description.
Paused monitors stay paused. Kuma's upside-down mode has no equivalent, so those monitors are
imported paused with a note.

Notifications attached to imported monitors become channels:

- An Opsvorn channel with the same name (ignoring case) is linked instead of creating a new one.
- Otherwise an admin's import creates the channel. Webhook, Slack, Discord, Teams, Mattermost,
  Google Chat, Telegram, email (SMTP), ntfy, Pushover, Gotify, PagerDuty and Opsgenie are converted.
- Other notification types, or invalid settings, are skipped with the reason, and the monitors are
  imported without them. Responders can import monitors but not create channels: create the channel
  under **Channels** with the same name and import again to link it.

A monitor whose converted settings are not valid (for example an HTTP monitor without a URL) is
listed as not imported rather than blocking the rest.

## Limits

- SQL Server checks the TDS pre-login (version and encryption support) and do not log in or query.
- Kafka checks broker metadata and the topic's partitions; they do not produce or consume.
- MQTT connects over TCP or TLS, not WebSocket. Docker endpoints can be the Unix socket, `http://`
  or `https://`, but TLS client certificates are not supported.
- MongoDB needs 3.6 or later (`OP_MSG`) and a `host:port`, not a `mongodb+srv://` seed list.
- Steam uses the A2S_INFO query with challenge support; split packets and GoldSource servers are not
  supported.
- Ping needs the system `ping` binary on the server or runner.
- DNSSEC relies on the resolver's AD flag rather than validating signatures itself.
