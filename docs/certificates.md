# Certificates & Domains

Certificates & Domains keeps an inventory of every TLS endpoint you run and the domains behind
them. Opsvorn connects to each endpoint on a schedule and grades its TLS setup from A+ to F. It pages
the owning service before a certificate expires or stops validating, and it records every
certificate change on a timeline. It also watches domain registrations through RDAP, and it watches
certificate transparency (CT) logs for certificates you didn't expect.

| Where | What |
| --- | --- |
| `apps/server/src/shared/certs.ts` | Types, settings defaults and validation, expiry helpers, import parsing, registrable domains, domain status |
| `apps/server/src/telemetry/certs/scanner.ts` | The TLS scanner: handshake, chain, trust, hostname, protocol and cipher probes, HSTS, OCSP |
| `apps/server/src/telemetry/certs/der.ts`, `mint.ts` | A minimal DER reader for OCSP and the sent chain, and test certificate minting |
| `apps/server/src/telemetry/certs/grade.ts` | The grading rubric and the endpoint status |
| `apps/server/src/telemetry/certs/store.ts` | DTOs, change detection, run-length scan history, retention |
| `apps/server/src/telemetry/certs/engine.ts` | Scan scheduling, alert evaluation, deletion |
| `apps/server/src/telemetry/certs/alerts.ts` | Pages (expiry, trust, grade, domain) and notices (changes) |
| `apps/server/src/telemetry/certs/inventory.ts` | Endpoint and domain CRUD, bulk import |
| `apps/server/src/telemetry/certs/discovery.ts` | Endpoints and domains discovered from monitors |
| `apps/server/src/telemetry/certs/rdap.ts` | RDAP lookups, the IANA bootstrap and CAA records |
| `apps/server/src/telemetry/certs/ct.ts` | Certificate transparency polling, flags and notices |
| `apps/server/src/telemetry/certs/metrics.ts` | The `certs.*` metrics |
| `apps/server/src/telemetry/certs/settings.ts`, `runtime.ts` | Settings storage and the background loops |
| `apps/server/src/api/certificates.ts` | The HTTP API |
| `apps/web/src/pages/certificates/` | The UI: inventory, endpoint detail, domains, transparency, changes and settings |
| `apps/server/scripts/demo-certs.ts`, `dev-certs.ts` | Demo data and the dev server |
| `apps/server/test/certs-*.test.ts` | Unit, scanner and API tests |

```mermaid
flowchart LR
  M[Monitors] -- discovery --> E[(Endpoints)]
  U[Add, import, API] --> E
  E -- due --> S[Scanner]
  S --> G[Grade and status]
  G --> A[applyScan]
  A --> H[(Scan history)]
  A --> C[(Changes)]
  C --> EV[Change events]
  C -- unexpected --> N[Notice channels]
  A --> AL[Alerts on the service]
  E -- registrable domain --> D[(Domains)]
  D -- RDAP and CAA --> AL
  D -- crt.sh --> CT[(CT entries)]
  CT -- flagged --> N
  E & D --> MT[certs.* metrics]
```

## Setting up

### Adding endpoints

An endpoint is a host, a port and an optional SNI name. Add one with **Add endpoint** on
`/certificates`:

- **Endpoint:** a hostname, `host:port` or a URL (`https://`, `smtp://`, `ldap://`… as in
  **Import endpoints** below). The port defaults to 443.
- **Kind** (**Protocol** in the dialog): how the TLS session starts.
  - `https` also fetches HSTS over HTTP/1.1. `tls` only does the handshake, for implicit-TLS ports
    such as SMTPS (465), IMAPS (993), POP3S (995), LDAPS (636) and FTPS (990).
  - The STARTTLS kinds speak the plain-text protocol first and upgrade to TLS, the way real
    clients do: `smtp` (`EHLO`, `STARTTLS`), `imap` (`STARTTLS`), `pop3` (`STLS`), `ftp`
    (`AUTH TLS`), `ldap` (the StartTLS extended operation), `xmpp` (stream features and
    `<starttls/>`, with the SNI name as the stream's `to` domain), `postgres` (`SSLRequest`) and
    `mysql` (the `CLIENT_SSL` handshake). Every probe of the scan repeats the upgrade, at most 3
    at a time per endpoint, so small mail servers aren't flooded.
  - Ports 443, 8443, 4443 and 9443 default to `https`; 25 and 587 to `smtp`, 143 to `imap`, 110
    to `pop3`, 21 to `ftp`, 389 to `ldap`, 5222 and 5269 to `xmpp`, 5432 to `postgres` and 3306
    to `mysql`; anything else to `tls`. Changing the kind in the dialog moves the port along when
    it still holds the previous kind's default.
  - When the server answers in the wrong protocol, refuses the upgrade or doesn't speak TLS at
    all, the error says so: "Not an IMAP server: it answered “220 mail.acme.test ESMTP ready”",
    "The PostgreSQL server does not accept SSL connections (ssl = off)", or "Not a TLS endpoint
    (the server did not answer with TLS). If it upgrades with STARTTLS (mail, LDAP, XMPP,
    databases), choose that endpoint type".
- **SNI name:** the name sent in the handshake and checked against the certificate. It defaults to
  the host. Use it when one address serves several names.
- **Connect to:** an address to connect to instead of resolving the host, such as `10.0.4.12`,
  `lb.internal:8443` or `[2001:db8::7]:443`. SNI, the hostname check and the HTTP `Host` header
  still use the endpoint's name. Use it to check one node behind a load balancer, or a server
  before DNS points at it.
- **Connect from:** a [private location](synthetics.md#private-locations) for an endpoint only
  reachable inside your network. Its runner makes the connection; grading, alerts and history work
  the same. An endpoint discovered from monitors that run only at private locations is scanned from
  there without choosing anything. While the location is offline, the endpoint keeps its last result,
  shows why it wasn't scanned and pages nobody.
- **Label, tags and service.** The service is who gets paged.
- **Scan right away:** scans before the dialog closes, which takes a few seconds. Otherwise the scan
  is queued.

**Import endpoints** (in the **⋯** menu) takes one endpoint per line, up to 10,000 lines:

```text
# comments and blank lines are skipped
shop.example.com
api.example.com:8443
https://status.example.com/health
tls://mail.example.com:993
smtp://mail.example.com:587
ldap://dir.example.com
postgresql://db.example.com
[2001:db8::10]:443
lb.example.com,443,checkout.example.com,Checkout behind the LB
```

The CSV form is `host,port,servername,label`. `wss://` URLs are https; `tls://`, `ssl://`,
`smtps://`, `imaps://`, `pop3s://`, `ldaps://` and `ftps://` are tls. `smtp://`, `imap://`,
`pop3://`, `ftp://`, `ldap://`, `xmpp://`, `postgres://` (or `postgresql://`) and `mysql://` use
STARTTLS on the protocol's port, unless the port is an implicit-TLS one (465, 636, 990, 993, 995),
which makes them tls. Other schemes, such as `http://`, are reported as having no TLS. Duplicates and endpoints that already exist are skipped, and each bad line is reported with its
line number. **Export CSV** downloads the inventory. Cells that start with `=`, `+`, `-` or `@` are
escaped so spreadsheets don't run them as formulas.

### Discovery from monitors

With **Discover endpoints from monitors** on (the default), Opsvorn adds the TLS endpoints your
monitors already use, owned by the monitor's service:

- HTTP monitors on `https://` URLs (unless they ignore TLS errors);
- TLS monitors (host, port and SNI name);
- TCP monitors with TLS on;
- SMTP, IMAP and POP3 monitors: implicit TLS as `tls`, STARTTLS as the protocol's own kind (a
  monitor with no security setting counts as SMTP STARTTLS on 587, or IMAPS and POP3S on 993 and
  995), plain text not at all;
- FTP monitors (implicit FTPS as `tls`, explicit as `ftp`), LDAP monitors (LDAPS as `tls`,
  StartTLS as `ldap`), PostgreSQL monitors that verify SSL, MySQL monitors with TLS on, and gRPC,
  Redis, MongoDB, RabbitMQ and MQTT monitors with TLS on (as `tls`);
- the URLs of API test steps, and the `goto` steps and script URLs of browser tests.

Monitors that ignore TLS errors are skipped. Discovery sets the kind only when it creates the
endpoint, so a kind you change by hand sticks.

Discovery runs every 10 minutes and on **Discover**. A discovered endpoint follows its monitor's
service until you set one by hand. When the last monitor is deleted, the endpoint stays and is
marked "Monitor deleted". Deleting a discovered endpoint leaves a hidden tombstone, so discovery
doesn't add it back while a monitor still targets it. Adding it by hand brings it back.

With **Track the registrable domain of every endpoint** on, `shop.acme.co.uk` adds `acme.co.uk` to
Domains. Special-use names (`.test`, `.example`, `.local`, `.internal`, `.lan`, `.corp` and the
like) and IP addresses are skipped.

### Who gets paged

Alerts go to the endpoint's or domain's service. Without one they go to the **Default service** in
settings. Without that, nothing pages: the problem still shows in the UI, the metrics and the
notices. Changing an endpoint's service moves its open alerts on the next evaluation.

### Notices

Unexpected changes and certificate transparency findings are notices: messages to notification
channels that never page. Pick the channels under **Settings → Notices**. The channels themselves
are managed on [Notification channels](notification-channels.md).

### Internal certificate authorities

Paste the PEM root certificates of your internal PKI under **Settings → Trust and grading →
Internal certificate authorities**. They are trusted in addition to the public store, so internal
endpoints can grade A+. Each certificate must be a CA certificate. Saving a change rescans every
enabled endpoint.

## Scanning

Each endpoint is scanned every `scanIntervalMinutes` (6 hours by default, with ±10% jitter so
endpoints added together spread out), on **Rescan**, and right after it is added. One scan:

1. **Handshake.** A full handshake accepting TLS 1.0 and up, with OCSP stapling and ALPN requested.
   It records the protocol, cipher, key exchange, ALPN, the chain the client built, whether it is
   trusted (public roots plus your internal CAs) and whether the name matches.
2. **Probes,** in parallel:
   - TLS 1.0, TLS 1.1 and TLS 1.3 on their own;
   - TLS 1.2 to capture the chain exactly as the server sends it (order, extra and root
     certificates);
   - TLS 1.2 cipher categories: forward secrecy, RSA key exchange, CBC, and anonymous or NULL
     suites (with `@SECLEVEL=0`, so weak suites can be detected);
   - for `https` endpoints, a `GET /` over HTTP/1.1 for the `Strict-Transport-Security` header.
3. **Chain repair (AIA).** When the chain doesn't reach a trusted root because an intermediate is
   missing, Opsvorn follows the "CA Issuers" URL of the top certificate the server sent, the way
   browsers do. It accepts DER, PEM and PKCS#7 (`.p7c`) downloads of up to 256 KB, follows up to 4
   levels, and stops at the first trusted root (public or one of your internal CAs). The detail
   page shows the downloaded certificates in the chain, marked "Downloaded via AIA".
4. **Revocation.** When nothing was stapled and the certificate has an OCSP URL, Opsvorn asks the
   responder itself (with a timeout of at most 5 s). When OCSP gives no answer (no URL, an error
   or "unknown") and the certificate has a CRL distribution point, Opsvorn downloads the CRL (DER
   or PEM, up to 16 MB), checks that it comes from the certificate's issuer and is signed by it, and
   looks the serial number up. A CRL past its next update is still used, with a note saying so.
   CRLs are cached until their next update (at
   least 10 minutes, at most 6 hours, for up to 8 CRLs and 48 MB), and failures for 10 minutes.
5. **Grade and status,** then the result is stored, compared with the previous one, and alerts are
   updated.

AIA and CRL downloads use http or https only and follow at most 3 redirects. No download, OCSP
included, connects to link-local or cloud metadata addresses.

Each connection uses `timeoutMs` (10 s by default). At most `concurrency` endpoints (4) are scanned
at once. A failed scan sets the status to `error` but keeps the last certificate seen, so its expiry
is still tracked and still pages. After `unreachableAfter` failures in a row (3), an "Unreachable"
change is recorded. Failed handshakes don't page by themselves; a monitor on the same host does
that job.

Scan history is stored as runs: consecutive scans with the same outcome (certificate, grade, score,
protocol, error) extend one row. History is kept for `historyDays` (90 days) and changes for at
least a year.

## Grading

The score starts at 100 and loses points for weaknesses. The score sets the grade: A from 90, B from
80, C from 65, D from 50, F below. Hard failures then cap the grade, whatever the score.

| Finding | Effect |
| --- | --- |
| Expired or not yet valid | Cap F |
| Not trusted (unknown CA, self-signed, broken chain) | Cap F |
| Hostname mismatch | Cap F |
| Revoked (OCSP or CRL) | Cap F |
| RSA key under 1024 bits, MD5 signature | Cap F |
| Anonymous or NULL cipher suites accepted | Cap F |
| Intermediate missing, and the AIA download doesn't reach a trusted root (or there is no AIA URL) | Cap F |
| Intermediate missing, repaired by the AIA download (browsers cope; curl, mobile apps and API clients fail) | Cap B |
| SHA-1 signature in the chain | Cap C |
| RSA or DSA key under 2048 bits, EC key under 256 bits | Cap C |
| TLS 1.0 or TLS 1.1 enabled | Cap B |
| No forward secrecy (no ECDHE or DHE suites) | Cap B |
| Expires within 7 days | −15 |
| Expires within 30 days | −5 |
| Lifetime over 398 days, from a public CA, issued since September 2020 | −5 |
| No TLS 1.3 | −5 |
| RSA key exchange still accepted | −5 |
| CBC suites accepted | −3 |
| No OCSP stapling (when the certificate has an OCSP URL) | −3 |
| Chain out of order / extra certificates / root sent | −3 / −2 / −1 |
| No HSTS (`https` only) | −5 |
| HSTS `max-age` under 180 days (`https` only) | −2 |

**A+** is an A with no cap and nothing failing, TLS 1.3, and (for `https`) HSTS of at least 180
days. The detail page lists every check with its outcome, the points it cost and how to fix it.

### Endpoint status

| Status | When |
| --- | --- |
| `critical` | Grade F, 7 days or less left, or a failure that caps at F |
| `warning` | 30 days or less left, grade C or lower, or any failing check |
| `ok` | Everything else |
| `error` | The last scan failed |
| `pending` | Not scanned yet |

The status gets worse with time between scans: a certificate that crosses 30 or 7 days left turns
`warning` or `critical` without a rescan.

## Alerts

Alerts are raised on the endpoint's service (see [Who gets paged](#who-gets-paged)) and resolve by
themselves once the problem is gone. A later, more severe level re-pages an acknowledged alert.
Pausing or deleting an endpoint resolves its alerts.

**Certificate expiry.** One alert per endpoint, raised when the certificate crosses the first of
the `thresholds` (days left: 30, 14, 7, 1) and escalated at each later one:

| Days left | 30 | 14 | 7 | 1 | Expired |
| --- | --- | --- | --- | --- | --- |
| Severity | info | warning | high | critical | critical |

With other thresholds, the last one and expiry are critical, the one before high, then warning, then
info. The alert resolves once the certificate is valid for longer than the largest threshold, for
example after a renewal.

**Trust.** With **Page when a certificate stops validating** on (the default), one alert per
endpoint (`certs:<host>:<port>:policy`):

- a missing intermediate certificate is `high`;
- revocation, a hostname mismatch and any other trust failure (expired chain, unknown CA,
  self-signed) are `critical`.

An expired leaf certificate is left to the expiry alert, so it doesn't page twice.

**Grade.** With **Alert when the grade falls below** set, a grade under it raises a `warning` on the
same alert key, when trust is fine.

Trust and grade alerts stay as they are while the latest scan fails, and are re-evaluated by the
next successful one.

**Domain expiry.** The same as certificates, with `domainThresholds` (60, 30, 14, 7 days):

| Days left | 60 | 30 | 14 | 7 or expired |
| --- | --- | --- | --- | --- |
| Severity | info | warning | high | critical |

**Domain registration status.** From the EPP status codes in RDAP:

| Status | Severity |
| --- | --- |
| `pendingDelete`, `redemptionPeriod` | critical |
| `clientHold`, `serverHold` (the domain doesn't resolve) | critical |
| `inactive` (no nameservers delegated) | high |

Alerts are evaluated after every scan and RDAP lookup, and every 5 minutes, so thresholds crossed
between scans still page on time.

## Changes

Each scan is compared with the previous one:

| Change | Expected | When |
| --- | :-: | --- |
| First seen | ✅ | The first certificate seen on the endpoint |
| Renewed | ✅ | A new certificate that expires later, while the old one was within `renewalWindowDays` (45) of expiry |
| Replaced unexpectedly | – | Any other certificate swap, such as a misrouted load balancer, an interception proxy or a manual reissue |
| Issuer changed | – | The new certificate comes from another CA |
| Key changed | ✅ | The key type or size changed (RSA → EC, for example) |
| Trust broken | – | It stopped validating |
| Trust restored | ✅ | It validates again |
| Grade dropped | – | A lower grade with a new finding (approaching expiry alone doesn't count) |
| Grade improved | ✅ | A higher grade with a finding fixed |
| Unreachable | – | `unreachableAfter` failed scans in a row |
| Reachable again | ✅ | The first successful scan after that |

Every change except "First seen" goes to the change-event timeline (source `certificates`, kind
`config`, tagged with host, port and change), so it shows next to incidents and on charts. The
unexpected ones are also sent to the notice channels when **Send notices** is on. Changes never
page by themselves; the alert rules above do.

`/certificates/changes` lists every change, with an "Unexpected only" filter.

## Domains

`/certificates/domains` tracks registered domains, added by hand or from endpoints. For each one,
Opsvorn looks up:

- **Registration** through RDAP, the successor to WHOIS: registrar, creation and expiry dates, last
  change, EPP status codes, nameservers and DNSSEC. The RDAP server comes from IANA's bootstrap
  file (`rdapBootstrapUrl`, cached for 24 hours). Lookups run every `rdapIntervalHours` (12), up to
  20 domains per pass. Failures retry sooner or later depending on the cause:

  | Failure | Retry after |
  | --- | --- |
  | The bootstrap file couldn't be loaded | 1 hour |
  | The TLD has no RDAP server | 7 days |
  | `404` (not registered, or not public) | 12 hours |
  | `429` (rate limited) | 6 hours |
  | Any other HTTP error | 2 hours |

- **CAA records** from DNS: the CAs allowed to issue for the domain. They set the expected issuers
  of the CT watch.

The domain status is `critical` with 7 days or less left or a critical registry status, `warning`
with 30 days or less left or any other registry problem, `error` when the lookup fails and no
expiry date is known, and `pending` until the first lookup.

Click a domain to open its drawer: registration, registry status explained, nameservers, CAA,
endpoints under the domain, and the CT watch settings. `/certificates/domains?domain=<id or name>`
opens it directly.

## Certificate transparency

Every publicly trusted certificate is published in CT logs before browsers accept it. With **Watch
certificate transparency** on for a domain (the default for domains added by hand), Opsvorn searches
the logs for the domain and its subdomains every `ctIntervalHours` (6), through crt.sh or any
crt.sh-compatible service (`ctBaseUrl`). Only unexpired certificates are fetched, and at most 3
domains are polled per 5-minute pass. **Poll now** polls one domain at once.

Each certificate found can be flagged:

| Flag | Meaning |
| --- | --- |
| Not deployed on any scanned endpoint (`unknown_cert`) | No scanned endpoint serves it, although the domain has scanned endpoints. It could be a staging certificate, a vendor's, or one issued to someone who shouldn't have it. |
| Unexpected issuer (`unexpected_issuer`) | Its issuer doesn't match what the domain expects |

**Expected issuers,** from the most to the least specific:

1. **Configured:** the domain's **Expected issuers** list, plus the CAs its CAA records allow (about
   35 CAA identifiers map to CA names, such as `letsencrypt.org` → Let's Encrypt and ISRG).
2. **Observed:** without those, the issuers of the certificates its endpoints serve.
3. **None:** without either, issuers aren't checked.

**States.** A flagged certificate is `open` until someone looks at it. **Acknowledge** marks it
`acknowledged`, and **Allow issuer** adds its issuer to the expected list and re-checks every
certificate of the domain. An entry also closes by itself when its flags clear, for example when a
scan finds it deployed.

**Baseline.** The first poll of a domain records what already exists without sending notices. Only
certificates from unexpected issuers open at that point. Later polls open every flagged
certificate.

**Notices.** Certificates from unexpected issuers are announced to the notice channels right away.
Undeployed certificates get a day's grace, as most are issued shortly before they are deployed. A
new undeployed certificate also triggers a rescan of the endpoints it names, so a deployment is
picked up quickly.

`/certificates/transparency` lists the entries, with the state and domain as filters and the issuer,
names, validity, log time and where each is deployed. Entries of certificates that expired more
than 30 days ago are deleted, whatever their state.

## Metrics

The `certs-metrics` loop writes these gauges every minute, so you can chart them and build metric
monitors on them like any other series:

| Metric | Tags | Value |
| --- | --- | --- |
| `certs.days_to_expiry` | `endpoint`, `host`, `port`, `service`, `issuer` | Days until the served certificate expires, negative once expired |
| `certs.grade_score` | The same | The score, 0–100 |
| `certs.reachable` | The same | 1 when the last handshake succeeded |
| `certs.endpoints` | `status` | Enabled endpoints per status |
| `certs.domain.days_to_expiry` | `domain`, `registrar`, `service` | Days until the registration expires |

`service` is the service alerts go to, including the default service. For example,
`min:certs.days_to_expiry{service:checkout} by {endpoint}` charts the checkout team's certificates.

## Settings

`/certificates/settings`. Everyone can read them; only admins can change them. Changes are audited.

| Setting | Default | Range | Purpose |
| --- | --- | --- | --- |
| `scanIntervalMinutes` | 360 | 5–10,080 | Time between scans of an endpoint |
| `concurrency` | 4 | 1–32 | Endpoints scanned at once |
| `timeoutMs` | 10,000 | 1,000–60,000 | Timeout per connection |
| `unreachableAfter` | 3 | 1–50 | Failed scans in a row before the endpoint counts as unreachable |
| `historyDays` | 90 | 1–3,650 | Scan history retention (changes are kept at least 365 days) |
| `thresholds` | 30, 14, 7, 1 | Up to 8 values, 1–365 | Certificate expiry alert thresholds, in days |
| `domainThresholds` | 60, 30, 14, 7 | Up to 8 values, 1–365 | Domain expiry alert thresholds, in days |
| `defaultServiceId` | none | | Paged for endpoints and domains without a service |
| `renewalWindowDays` | 45 | 1–365 | A new certificate this close to the old one's expiry is a planned renewal |
| `pageOnTrustFailure` | on | | Page when a certificate stops validating |
| `minGrade` | none | A+–D | Warn when the grade falls below this |
| `extraCaPem` | empty | Up to 200,000 characters | Internal root CAs (PEM) |
| `notifyOnChange` | on | | Send notices |
| `noticeChannelIds` | none | Up to 50 | Notice channels |
| `autoDiscover` | on | | Discover endpoints from monitors |
| `autoDiscoverDomains` | on | | Track the registrable domain of every endpoint |
| `rdapEnabled` | on | | Look up domain registrations |
| `rdapIntervalHours` | 12 | 1–168 | Time between RDAP lookups of a domain |
| `rdapBootstrapUrl` | `https://data.iana.org/rdap/dns.json` | | IANA's map of TLDs to RDAP servers |
| `ctEnabled` | on | | Poll CT logs for domains with the watch on |
| `ctIntervalHours` | 6 | 1–168 | Time between CT polls of a domain |
| `ctBaseUrl` | `https://crt.sh` | | A crt.sh-compatible search service |

## HTTP API

All routes are under `/api/v1`. Reads need the `viewer` role, changes `responder`, and settings
`admin`. Every change is audited. Times are epoch milliseconds. Scripts can use a personal API key
(`vgl_…`, under Profile → API keys):

```sh
export OPSVORN=https://opsvorn.example.com OPSVORN_TOKEN=vgl_...

# Add an endpoint and scan it before answering
curl -X POST $OPSVORN/api/v1/certificates \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H 'content-type: application/json' \
  -d '{"host": "checkout.example.com", "serviceId": "<service id>", "tags": ["payments"], "scanNow": true}'

# Check one node behind the load balancer
curl -X POST $OPSVORN/api/v1/certificates \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H 'content-type: application/json' \
  -d '{"host": "www.example.com", "address": "10.0.4.12", "label": "www on node 12"}'

# Import a list
curl -X POST $OPSVORN/api/v1/certificates/import \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H 'content-type: application/json' \
  -d '{"text": "shop.example.com\napi.example.com:8443\ntls://mail.example.com:993", "tags": ["imported"]}'

# Everything expiring within 14 days
curl -s $OPSVORN/api/v1/certificates -H "Authorization: Bearer $OPSVORN_TOKEN" \
  | jq -r --argjson now "$(date +%s000)" \
    '.endpoints[] | select(.notAfter != null and .notAfter - $now < 14*86400000) | "\(.host):\(.port) \(.grade) \(.notAfter / 1000 | todate)"'

# Rescan after a deploy
curl -X POST $OPSVORN/api/v1/certificates/<endpoint id>/scan -H "Authorization: Bearer $OPSVORN_TOKEN"

# Unexpected changes of the last day
curl -s "$OPSVORN/api/v1/certificates/changes?unexpected=1&since=$(( ($(date +%s) - 86400) * 1000 ))" \
  -H "Authorization: Bearer $OPSVORN_TOKEN"

# Watch a domain and only allow Let's Encrypt
curl -X POST $OPSVORN/api/v1/certificates/domains \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H 'content-type: application/json' \
  -d '{"domain": "example.com", "watchCt": true, "allowedIssuers": ["Let'"'"'s Encrypt"]}'
```

| Method and path | Role | Body or query | Returns |
| --- | --- | --- | --- |
| `GET /certificates` | viewer | | `{endpoints, summary}`. The summary counts endpoints by status and grade, expired and expiring ones (7 and 30 days), untrusted ones, the next expiry, issuers, domains, open CT entries and changes in the last 7 days |
| `POST /certificates` | responder | `host` (hostname, `host:port` or URL), `port`, `servername`, `address`, `locationId`, `label`, `kind` (`https` or `tls`), `tags` (up to 20), `enabled`, `serviceId`, `scanNow` | `201` and the endpoint detail. `409` when it already exists |
| `POST /certificates/import` | responder | `{text, serviceId?, locationId?, tags?}`, up to 10,000 lines | `{created, existing, errors: [{line, text, error}], ids}` |
| `GET /certificates/export` | viewer | | CSV: host, port, SNI name, label, status, grade, expiry, days left, issuer, subject, serial, protocol, service, source, last scan |
| `POST /certificates/scan` | responder | `{ids?}` (all enabled endpoints without `ids`) | `{queued}` |
| `POST /certificates/discover` | responder | | `{created, updated, orphaned, domainsCreated, domainsRemoved}` |
| `GET /certificates/changes` | viewer | `since`, `limit` (≤ 1000, default 200), `unexpected=1`, `endpointId` | `{changes}`, newest first |
| `GET /certificates/:id` | viewer | | `{endpoint, result, changes, history, monitors, domain, alerts}`. `result` is the full last scan: chain, protocols, ciphers, HSTS, OCSP and every grading check |
| `PATCH /certificates/:id` | responder | `label`, `address`, `locationId` (null = automatic), `kind`, `tags`, `enabled`, `serviceId` | The endpoint detail |
| `DELETE /certificates/:id` | responder | | `204`. Open alerts are resolved first |
| `POST /certificates/:id/scan` | responder | | Scans now and returns the endpoint detail. `409` with the reason when its private location is unavailable |
| `GET /certificates/domains` | viewer | | `{domains}` |
| `POST /certificates/domains` | responder | `{domain, serviceId?, watchCt?, allowedIssuers?}` | `201` and the domain. `409` when it is already tracked |
| `PATCH /certificates/domains/:id` | responder | `serviceId`, `watchCt`, `allowedIssuers` (up to 50) | The domain |
| `DELETE /certificates/domains/:id` | responder | | `204` |
| `POST /certificates/domains/:id/check` | responder | | Looks up RDAP and CAA now; returns the domain |
| `POST /certificates/domains/:id/ct` | responder | | Polls CT now: `{found, added, open, baseline}`. `502` when the search service fails |
| `POST /certificates/domains/:id/allow-issuer` | responder | `{issuer}` | Adds the issuer to the expected list, re-checks the domain's entries and returns the domain |
| `GET /certificates/ct` | viewer | `domainId`, `state` (`open`, `acknowledged`, `ok`), `limit` (≤ 5000, default 500) | `{entries, domains}` |
| `POST /certificates/ct/ack` | responder | `{ids}` | `{acknowledged}` |
| `GET /certificates/settings` | viewer | | The settings |
| `PUT /certificates/settings` | admin | Any subset of the settings | The settings. Unknown services or channels and invalid CA certificates are `400` |

## UI

`/certificates` is in the Monitor section of the navigation, under Synthetics. Its tabs:

| Page | Shows |
| --- | --- |
| Inventory (`/certificates`) | Tiles for expired certificates, expiring in 7 and 30 days, trust failures, the next expiry and domains expiring; grade and issuer breakdowns; the endpoint table with grade, status, expiry, issuer, protocol, service and the top problem. Search, filters (status, grade, expiry, issuer, service) and sorting are kept in the URL. Bulk rescan, pause, resume and delete; add, import, export and discover |
| Endpoint (`/certificates/<id>`) | Open alerts and trust problems first, then the grade with every check, the certificate and its chain (as built and as sent), protocols and ciphers, HSTS, revocation, the connection, the owner, the monitors that use it and its domain, changes and the scan history. Edit, rescan, pause and delete |
| Domains (`/certificates/domains`) | Tiles for registrations expiring, status problems, failing lookups and CT certificates to review. Per domain: registration expiry, registrar, registry status, DNSSEC, the CT watch and its endpoints, with a drawer for the details and settings |
| Transparency (`/certificates/transparency`) | CT entries to review, acknowledged and fine, with bulk acknowledge, and allow issuer per entry |
| Changes (`/certificates/changes`) | Every certificate change with what changed, before and after |
| Settings (`/certificates/settings`) | The settings above |

Endpoint pages link to their domain, domains link to their endpoints and CT entries, and alerts link
back to the endpoint page.

## Dev data

```sh
pnpm build
PORT=4014 pnpm --filter @opsvorn/server exec tsx scripts/dev-certs.ts
```

This starts Opsvorn in memory and serves ten TLS endpoints locally, signed by a private demo CA that
stands in for a public one. It seeds weeks of scan history, then scans everything for real:

| Endpoint | Grade | Story |
| --- | --- | --- |
| `api.acme.test` | A+ | Replaced 2 days ago, weeks before expiry, and moved from RSA to EC |
| `shop.acme.test` | A+ | Renewed on time 20 days ago |
| `checkout.acme.test` | A+ | Expires in 9 days (warning alert) |
| `auth.acme.test` | B | Doesn't send its intermediate (high alert) |
| `partners.acme.test` | B | Turned TLS 1.0 and 1.1 back on 4 days ago |
| `search.acme.test` | B | Expires in 5 days, short HSTS (high alert) |
| `mail.acme.test:993` | C | 1024-bit key, SHA-1, TLS 1.0 |
| `grafana.ops.acme.test` | F | Self-signed, no service, so nobody is paged |
| `old-promo.acme.test` | F | Expired |
| `status.acme.test` | F | Serves the wrong certificate since today (critical alert) |

It also tracks three domains through a local RDAP and CT stand-in: `acme.test` (CAA for Let's
Encrypt, two CT certificates to review), `acme-shop.test` (expires in 12 days, high alert) and
`acme-pay.test` (in its redemption period). A local webhook sink stands in for the ops channel and
prints every notice and page. Sign in as `dev@example.com` / `opsvorn-dev-pass`.

## Background jobs

All loops run on the leader only.

| Job | Every | First after | Does |
| --- | --- | --- | --- |
| `certs-scan` | 30 s | 5 s | Scans due endpoints in batches, for up to 4 minutes per run |
| `certs-discover` | 10 min | 3 s | Discovers endpoints and domains from monitors |
| `certs-domains` | 5 min | 15 s | RDAP lookups that are due (up to 20) and CT polls that are due (up to 3) |
| `certs-evaluate` | 5 min | 60 s | Re-evaluates every alert, re-checks CT flags and sends CT notices |
| `certs-metrics` | 60 s | 30 s | Writes the `certs.*` metrics |
| `certs-retention` | 1 h | 5 min | Deletes old scan history, changes and CT entries |

## Data model

| Table | Holds |
| --- | --- |
| `cert_endpoints` | One row per host, port and SNI name: settings, owner, the last scan and its outcome, and alert state |
| `cert_scans` | Scan history as runs of identical outcomes (`at`, `last_at`, `count`) |
| `cert_changes` | Changes with before and after snapshots |
| `cert_domains` | Registration data, CAA, the CT watch and alert state |
| `cert_ct_entries` | Certificates found in CT logs, one per domain, serial and issuer, with flags, state and where they are deployed |

## Limits and known gaps

- **STARTTLS covers eight protocols** (SMTP, IMAP, POP3, FTP, LDAP, XMPP, PostgreSQL, MySQL).
  Others, such as NNTP, Sieve or IRC, need an implicit-TLS port. SMTP endpoints get no MTA-STS or
  DANE checks.
- **Domains and certificate transparency are public lookups.** Opsvorn makes them itself, also for
  endpoints scanned from a private location.
- **Cipher probing is by category.** 3DES and RC4 aren't reported on their own: 3DES counts as CBC,
  and RC4 can't be detected because Node's OpenSSL no longer offers it.
- **Revocation of the leaf only.** CRLs are checked only when OCSP gives no answer, and only for
  the leaf certificate; delta CRLs, indirect CRLs and partitioned distribution points aren't
  supported. Must-staple isn't enforced.
- **CT through crt.sh.** crt.sh is free but often slow or busy; failures are shown on the domain and
  retried after `ctIntervalHours`. Certificates from private CAs never appear in CT logs.
- **RDAP coverage.** Some country-code TLDs have no RDAP server; their domains show "The .xx registry
  does not offer RDAP" and are retried weekly. There is no WHOIS fallback.
- **No paging without an owner.** Endpoints and domains with no service and no default service only
  show their problems in the UI, the metrics and the notices.
