# Application security: dependencies, API inventory, attack detection and the edge denylist

Opsvorn checks what your services ship and what they are hit with. CI uploads SBOMs and lockfiles.
Opsvorn matches every package against [OSV](https://osv.dev), applies a license policy, and flags
vulnerabilities in packages that production actually loads as **reachable**, using runtime evidence
from traces. The same traces build an **API inventory**: every endpoint seen in production, diffed
against the service's OpenAPI spec to find shadow (undocumented), zombie (deprecated but still
called) and orphan endpoints. Endpoints that are unauthenticated or carry personal data get tags.
Spans and access logs are scanned for attacks (SQL injection, XSS, path traversal, SSRF,
Log4Shell…) and for credential stuffing, brute force and account takeover. Attacks are grouped into
**signals**. A signal pages the on-call through the paging engine and can add the attacker to an
**IP denylist** that nginx, HAProxy, Envoy or your own middleware enforce at the edge. IaC scans
(Kubernetes, Terraform plans, Dockerfiles) and secret scans feed the same findings workflow. A weekly
digest goes to your notification channels.

It is the equivalent of Datadog Code Security (Software Composition Analysis with runtime
reachability, IaC Security, Secret Scanning) and App and API Protection (threat detection, security
signals, the API catalog, IP blocking). Because it is built into the on-call product, an attack pages
the on-call directly.

| Where | What |
| --- | --- |
| `apps/server/src/security/appsec/sca.ts` | SBOM and lockfile ingestion, service rescans |
| `apps/server/src/security/appsec/parsers.ts` | CycloneDX, SPDX and lockfile parsers (`textformats.ts`: XML and TOML readers) |
| `apps/server/src/security/appsec/osv.ts` | OSV client with a database cache, offline dump imports, matching |
| `apps/server/src/security/appsec/versions.ts` | Version ordering per ecosystem and OSV range evaluation |
| `apps/server/src/security/appsec/cvss.ts` | CVSS base scores (v2 and v3.x exact, v4 estimated) and severity buckets |
| `apps/server/src/security/appsec/licenses.ts` | SPDX license expressions, categories and the deny policy |
| `apps/server/src/security/appsec/findings.ts` | Findings: derivation, reconciliation, triage, bulk updates, cases |
| `apps/server/src/security/appsec/scanner.ts` | Span and log scanner: runtime packages, endpoints, attack events |
| `apps/server/src/security/appsec/rules.ts` | Attack payload rules and the login behaviour tracker |
| `apps/server/src/security/appsec/inventory.ts` | API inventory, endpoint statuses and tags |
| `apps/server/src/security/appsec/openapi.ts` | OpenAPI 3.x / Swagger 2.0 parsing and route matching |
| `apps/server/src/security/appsec/signals.ts` | Signals, paging, auto-block, auto-resolve |
| `apps/server/src/security/appsec/denylist.ts` | Denylist and the edge feed formats (`ip.ts`: IPv4/IPv6 and CIDR handling) |
| `apps/server/src/security/appsec/scans.ts` | IaC and secret scans (`iac.ts` and `secrets.ts` hold the rules) |
| `apps/server/src/security/appsec/digest.ts` | Weekly digest |
| `apps/server/src/security/appsec/runtime.ts` | Background loops: scanner, OSV refresh, housekeeping, retention, digest |
| `apps/server/src/security/appsec/overview.ts` | The overview: posture, trend, risk per service, live attacks |
| `apps/server/src/security/appsec/settings.ts` | Settings and their defaults |
| `apps/server/src/security/appsec/types.ts` | API types shared with the web app |
| `apps/server/src/api/appsec.ts` | `/api/v1/appsec/*` and the edge feed `/appsec/v1/denylist` |
| `apps/web/src/pages/app-security/` | `/app-security` pages |
| `apps/server/scripts/demo-appsec.ts` | Demo data (part of `pnpm demo`) |
| `apps/server/scripts/dev-appsec.ts` | Standalone dev server with only the demo data |
| `apps/server/test/appsec*.test.ts` | Tests |

```mermaid
flowchart LR
  CI[CI: SBOMs, lockfiles,<br>IaC, secrets, OpenAPI] --> API[api/v1/appsec]
  API --> SB[(appsec_sboms<br>appsec_packages)]
  OSV[OSV.dev or<br>imported dump] --> V[(appsec_vulns)]
  SB --> F[(appsec_findings)]
  V --> F
  SP[(spans, logs)] --> SC[scanner]
  SC --> RT[(runtime packages)]
  RT -->|reachable| F
  SC --> EP[(appsec_endpoints)]
  SPEC[(appsec_api_specs)] --> INV[API inventory]
  EP --> INV
  SC --> AE[(appsec_attack_events)]
  AE --> SG[(appsec_signals)]
  SG -->|page| AL[alerts, on-call]
  SG -->|auto-block| DL[(appsec_denylist)]
  DL --> FEED[edge feed]
  FEED --> EDGE[nginx, HAProxy,<br>Envoy, middleware]
  F --> DG[weekly digest] --> CH[channels]
```

## Try it

```sh
pnpm build                                                     # the UI is served from apps/web/dist
PORT=4031 pnpm --filter @opsvorn/server exec tsx scripts/dev-appsec.ts
```

The dev server runs Opsvorn in memory with only the application security demo and prints the login
(`dev@example.com` / `opsvorn-dev-pass`). The demo contains:

- dependency manifests of six shop services, matched against a curated OSV snapshot
- IaC and secret scans
- the checkout and payments OpenAPI specs
- five hours of traffic with nine attack campaigns and the on-call's triage
- a live feed of new attack attempts

`pnpm demo` seeds the same data next to every other area.

The UI is under **Security → App & API security** (`/app-security`):

| Page | What it shows |
| --- | --- |
| Overview | Open findings by severity, the 30-day trend, risk per service, live attacks, API posture |
| Findings | Vulnerabilities, license violations, IaC and secret issues, with triage, assignment and bulk actions |
| Libraries | Every package across services: versions, licenses, vulnerabilities, the services using it |
| SBOMs | Uploaded manifests per service with their packages, uploads and rescans |
| API inventory | Endpoints per service with status, tags, traffic, errors and attacks; OpenAPI specs |
| Attacks | Signals, attempts over time, top attacking addresses, targeted services and endpoints, **Test rules** |
| Denylist | Blocked addresses and ranges, and setup snippets for each edge |
| Scans | IaC and secret scan history and issues |
| Settings | OSV, license policy, paging, detection, denylist, digest |

A signal opens on its own page (`/app-security/attacks/:id`) with its activity, the attempts and the
source address. A vulnerability opens at `/app-security/vulnerabilities/:id` (OSV id or alias such
as a CVE) with the advisory, affected packages and services, and references.

## Setup

Settings are on the **Settings** tab (`GET /api/v1/appsec/settings`; `PUT` needs the admin role)
and are stored under the `appsec_settings` key. Defaults:

| Setting | Default | Meaning |
| --- | --- | --- |
| `osvMode` | `online` | `online` queries `osvUrl` (`https://api.osv.dev`) and caches results for `osvCacheHours` (24). `offline` only uses imported OSV dumps. |
| `licenseDeny` | `AGPL-*`, `GPL-*`, `SSPL-1.0` | SPDX ids or `*` patterns that raise license findings |
| `pagingServiceId` | none | On-call service that attack signals page. Nothing pages until it is set. |
| `pageSeverity` | `high` | Lowest signal severity that pages |
| `detection.enabled` | on | Scan spans for attacks |
| `detection.logs` | on | Also scan access logs |
| `detection.windowMinutes` | 10 | Window for the login rules |
| `detection.bruteForceThreshold` | 20 | Failed logins from one address within the window that count as brute force |
| `detection.credentialStuffingUsers` | 10 | Distinct accounts with failed logins from one address that count as credential stuffing |
| `detection.autoResolveHours` | 24 | Quiet hours after which a signal resolves itself and its alert |
| `detection.allowlist` | empty | Addresses and CIDRs that never raise signals (your own scanners, health checks) |
| `denylist.enabled` | off | Publish the denylist on the edge feed. While off, the feed is empty. |
| `denylist.autoBlock` | off | Block the source of new signals automatically |
| `denylist.autoBlockSeverity` | `critical` | Lowest signal severity that auto-blocks |
| `denylist.autoBlockMinutes` | 1440 | Duration of automatic blocks |
| `digest.enabled` | off | Send the weekly digest |
| `digest.channelIds` | empty | Notification channels (set up under `/channels`) that receive the digest |
| `digest.dayOfWeek`, `digest.hour` | 1 (Monday), 9 | When the digest goes out, in server local time |

To get going:

1. Create an API key with the **responder** role for CI. Keys are sent as
   `Authorization: Bearer vgl_…`. A key never gets more than its user's role.
2. Upload a manifest per service from CI (below).
3. Pick the on-call service that attack signals page.
4. Send traces (and access logs) as usual. The scanner needs no agent.

## Software composition analysis

### Uploading manifests from CI

`POST /api/v1/appsec/sbom` takes the manifest as the raw body, with metadata in the query string:

```sh
# CycloneDX from the npm tree, uploaded for the checkout service at this commit
npx @cyclonedx/cyclonedx-npm --output-file bom.json
curl -fsS -X POST \
  -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'content-type: application/octet-stream' \
  --data-binary @bom.json \
  "$OPSVORN_URL/api/v1/appsec/sbom?service=checkout&version=$GITHUB_SHA&source=ci"

# A lockfile works just as well; the file name picks the parser
curl -fsS -X POST -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'content-type: application/octet-stream' --data-binary @poetry.lock \
  "$OPSVORN_URL/api/v1/appsec/sbom?service=search&filename=poetry.lock"
```

| Query | Meaning |
| --- | --- |
| `service` | Service name as reported in traces (`service.name`). Optional when the SBOM names its application (CycloneDX `metadata.component`). |
| `filename` | Original file name. Picks the parser for lockfiles and names the manifest. |
| `manifest` | Manifest identity when a service has several (`api/package-lock.json`, `worker/go.sum`). Defaults to the file name. |
| `format` | Forces a format. Normally it is detected from the name and content. |
| `version` | Release or commit, shown on the SBOM |
| `source` | `ci` or `api` |

A JSON body can wrap the document instead:
`{"service": "checkout", "content": "<manifest text>", "filename": "package-lock.json"}`.
`POST /api/v1/appsec/sboms` is the same endpoint.

Supported formats: CycloneDX JSON and XML, SPDX JSON and tag-value, `package-lock.json`,
`pnpm-lock.yaml`, `yarn.lock`, `requirements.txt`, `Pipfile.lock`, `poetry.lock`, `Cargo.lock`,
`go.sum`, `go.mod`, `Gemfile.lock`, `composer.lock`, `gradle.lockfile` and `packages.lock.json`
(NuGet). Uploads are limited to 25 MB and 50,000 packages.

Each upload becomes the current SBOM for its (service, manifest), and the last 20 uploads are kept.
The response reports:

- packages added and removed since the previous upload
- findings opened, reopened and fixed
- OSV lookups
- parser warnings

Manifests are also scanned for leaked credentials, such as registry tokens in resolved URLs. Those
become secret findings.

### Matching

Packages from npm, PyPI, Go, Maven, crates.io, RubyGems, NuGet, Packagist, Pub and Hex are matched
against OSV by ecosystem, name and version:

- **Online** (default): OSV `querybatch` for unknown or stale packages, then the full records.
  Results are cached in the database for 24 hours. Every 6 hours the cache is refreshed and every
  service is matched again.
- **Offline**: an admin imports an OSV dump (`POST /api/v1/appsec/osv/import`, or the Settings
  page). Accepted forms are OSV's `all.zip` archives, a JSON array or JSONL, with up to 200 MB and
  250,000 records. Per-ecosystem archives such as
  `https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip` keep the import small. Versions
  are compared with each ecosystem's rules: semver (npm, crates.io, Go, NuGet, Packagist), PEP 440
  (PyPI), RubyGems and Maven.

A finding's severity comes from the CVSS vector. v2 and v3.x scores are computed exactly; v4 is
estimated. Without a vector, the advisory's database severity is used. Packages used only in
development are lowered one level. The fix shown is the lowest fixed version above the one you run.

### Reachability

A vulnerability is **reachable** when production shows that the package is loaded. The evidence
comes from:

- **declared dependencies**: a resource attribute `appsec.dependencies` (or `opsvorn.dependencies`)
  holding purls, `ecosystem:name@version` or `name@version` entries, as a list, a JSON array or a
  comma-separated string
- **stack traces**: third-party frames in the stack traces of error spans (Node, Python, Ruby, Go)
- **instrumentation scopes**: `@opentelemetry/instrumentation-pg` means `pg` is loaded, and
  `opentelemetry.instrumentation.psycopg2` means `psycopg2` is loaded

Reachable findings sort first and are marked in the UI, the API (`reachable=true`) and the digest.

### License policy

Every package license is parsed as an SPDX expression. A package violates the policy when the
expression cannot be satisfied without a denied license:

- `MIT OR GPL-3.0` is fine, because one alternative is allowed
- `MIT AND GPL-3.0` is not, because every part of an `AND` must be allowed

Violations become `license` findings: high for network copyleft (AGPL, SSPL), medium for other
denied licenses, low when only development dependencies use the package. The **Libraries** page
filters by license, and `GET /api/v1/appsec/licenses` returns the totals with the policy verdicts.

## Findings

Every issue (vulnerability, license, IaC, secret) is a finding for one service:

| Status | Meaning |
| --- | --- |
| `open` | New or reopened |
| `in_progress` | Someone is working on it |
| `risk_accepted` | Accepted with a reason, optionally until a date; reopens when that date passes |
| `false_positive` | Not applicable, with a reason |
| `fixed` | Set automatically when the next upload or scan no longer has it, or set manually |

- A finding that comes back after being fixed is **reopened**, and its reason says why
  ("Reintroduced" or "Still detected after being marked fixed").
- Findings can be assigned to users and filtered by team. The team comes from the service catalog's
  service definitions.
- Bulk updates (`POST /findings/bulk`) apply one change to many findings.
- A finding can open a case (`POST /findings/:id/case`, optional body `{ projectId, title, priority }`)
  when the cases area is installed. Without a `projectId` (an id or a key such as `SEC`), the case goes
  to the first open case project that looks like a security project (`SEC`, `AppSec`, "Security",
  "Vulnerability…"), else the first open project. The case's source is the finding, and its
  priority follows the severity (critical P1 to low P4). With no case project yet the endpoint
  returns 409. Without the cases area it returns 501, and the UI copies the finding as Markdown
  instead.

## API inventory

The scanner reads server spans (method, route, status, client address and, when captured, request
headers) and keeps one endpoint per (service, method, route). The route is the span's `http.route`
or its APM resource name. Requests that have no framework route and fail are skipped, so scanners
probing random paths don't fill the inventory. Each endpoint records:

- first and last seen
- requests and error rate over the last 24 hours
- requests with and without credentials
- environments and a sample path
- parameter and attribute names that look like personal data

Upload a spec per service to diff the inventory against it:

```sh
curl -fsS -X PUT -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'content-type: application/octet-stream' --data-binary @openapi.yaml \
  "$OPSVORN_URL/api/v1/appsec/api/specs/checkout"
```

OpenAPI 3.x and Swagger 2.0 are accepted, as JSON or YAML, up to 10 MB. Endpoint statuses:

| Status | Meaning |
| --- | --- |
| `documented` | In the spec and called |
| `shadow` | Called but not in the spec |
| `zombie` | Marked `deprecated` in the spec but still called |
| `orphan` | In the spec but not called for 30 days |
| `no_spec` | The service has no spec |

Tags:

| Tag | When |
| --- | --- |
| `unauthenticated` | Requests without credentials are seen and none with, or the spec declares no security for it |
| `pii` | Query, body or span attribute names look like personal data (email, phone, SSN, passport, birth date, card number…) |
| `public` | Called from a public address |
| `under_attack` | Attack attempts in the last 24 hours |
| `deprecated` | Deprecated in the spec |
| `errors` | Error rate above 5% over at least 20 requests in 24 hours |

Endpoints not seen for 90 days are deleted.

## Attack detection

Every 30 seconds the leader scans new spans and access logs. Spans are read two minutes behind real
time so late spans arrive first. The first run looks back 24 hours. Access logs can use structured
attributes or the common and combined log formats. The client address is the first public address
in `X-Forwarded-For`, or else the peer address.

| Rule | Kind | Severity | Detects |
| --- | --- | --- | --- |
| `sqli` | payload | high | SQL syntax in parameters: tautologies, `UNION SELECT`, stacked queries, time-based probes |
| `xss` | payload | medium | HTML or JavaScript injection: script tags, event handlers, `javascript:` URLs |
| `lfi` | payload | high | Directory traversal or reads of system files (`/etc/passwd`, `win.ini`, `php://` wrappers) |
| `cmdi` | payload | high | Shell metacharacters followed by commands, or shell interpreters in parameters |
| `ssrf` | payload | high | Parameters pointing at cloud metadata endpoints, loopback or private addresses, non-HTTP schemes |
| `jndi` | payload | critical | Log4Shell lookups (`${jndi:ldap://…}`), including obfuscated forms, anywhere in the request |
| `ssti` | payload | high | Server-side template expressions such as `{{7*7}}` or Jinja object traversal |
| `scanner` | payload | low | User agents of vulnerability scanners and attack tools (sqlmap, nikto, nuclei…) |
| `recon` | payload | low, medium when the response succeeded | Requests for secrets and admin surfaces (`/.env`, `/.git/config`, actuator, phpMyAdmin) |
| `credential_stuffing` | behavioral | high | Failed logins for many accounts from one address within the window |
| `brute_force` | behavioral | high | Many failed logins from one address within the window |
| `account_takeover` | behavioral | critical | A successful login from an address that just failed repeatedly |

Payload rules look at the path, query, user agent, captured headers and body attributes.

The login rules need to know that a request is a login and whether it worked. There are two ways:

- **Explicit attributes**: `appsec.events.users.login.success.track` or
  `appsec.events.users.login.failure.track` (Datadog's names), or `opsvorn.login.success`. The user
  comes from `usr.login`, `opsvorn.login.user` or the Datadog login user attributes.
- **Inferred**: a `POST` to a login, sign-in, auth, session or token route. 400, 401, 403 and 422
  are failures; 2xx and 3xx are successes.

**Test rules** on the Attacks page (`POST /api/v1/appsec/rules/test`) runs a sample request through
the rules and shows what matches.

### Signals and paging

Attempts are grouped into one **signal** per (rule, source address).

- **Paging.** The first time a signal reaches `pageSeverity`, and a paging service is set, it
  creates an alert with a dedup key. Later attempts update the signal, not the alert.
- **Triage.** Statuses are `open`, `in_progress`, `resolved` and `false_positive`. Resolving a
  signal or marking it false positive resolves its alert. A false positive also suppresses that
  (rule, address) pair for 30 days.
- **Auto-resolve.** A signal with no attempts for `autoResolveHours` resolves itself and its alert.
- **Blocking.** **Block** on a signal (`POST /signals/:id/block`) adds its address to the
  denylist. When the denylist and auto-block are both on, signals at or above `autoBlockSeverity`
  from public addresses are blocked automatically for `autoBlockMinutes`.
- **Addresses.** `GET /api/v1/appsec/ips/:ip` summarizes one address: whether it is blocked, its
  signals, attempts, rules, services, and first and last seen.

## Edge denylist

The denylist holds addresses and CIDR ranges (IPv4 and IPv6) with a reason and an optional expiry.
Entries are added by hand, from a signal, or by auto-block. Ranges wider than /8 (IPv4) or /32
(IPv6) are refused. Expired entries are pruned every minute.

The edge pulls the list from the feed:

```
GET /appsec/v1/denylist?format=json|text|nginx|haproxy|envoy
Authorization: Bearer vgl_…        (an API key with the viewer role is enough)
```

The feed sends an `ETag`. Poll with `If-None-Match` to get `304 Not Modified` until the list
changes. The feed is empty while the denylist is disabled in Settings, so you can install the edge
configuration first and switch enforcement on from Opsvorn. Signed-in users can download the same
documents from `GET /api/v1/appsec/denylist/export?format=…`. The **Denylist** page shows these
snippets with your server's address filled in.

### nginx

Refresh an include file from cron, and reload only when it changed:

```sh
#!/bin/sh
# /usr/local/bin/opsvorn-denylist, run every minute from cron
set -eu
out=/etc/nginx/opsvorn-denylist.conf
code=$(curl -sS -o "$out.new" -w '%{http_code}' \
  -H "Authorization: Bearer $OPSVORN_API_KEY" \
  --etag-compare "$out.etag" --etag-save "$out.etag" \
  "$OPSVORN_URL/appsec/v1/denylist?format=nginx")
if [ "$code" = 200 ]; then mv "$out.new" "$out" && nginx -t -q && nginx -s reload; else rm -f "$out.new"; fi
```

```nginx
server {
    # Behind a load balancer, restore the client address first (real_ip module):
    # set_real_ip_from 10.0.0.0/8; real_ip_header X-Forwarded-For; real_ip_recursive on;
    include /etc/nginx/opsvorn-denylist.conf;    # "deny 203.0.113.66;" lines
    ...
}
```

### HAProxy

Fetch `format=haproxy` to `/etc/haproxy/opsvorn-denylist.lst` the same way, then reload HAProxy:

```haproxy
frontend www
    bind :443 ssl crt /etc/haproxy/site.pem
    acl opsvorn_denied src -f /etc/haproxy/opsvorn-denylist.lst
    http-request deny deny_status 403 if opsvorn_denied
```

### Envoy

`format=envoy` returns the `rules` of an RBAC filter. Template it into your bootstrap, or serve it
from your control plane:

```yaml
http_filters:
  - name: envoy.filters.http.rbac
    typed_config:
      "@type": type.googleapis.com/envoy.extensions.filters.http.rbac.v3.RBAC
      rules:                       # the "rules" object from ?format=envoy
        action: DENY
        policies:
          opsvorn-denylist:
            permissions: [{ any: true }]
            principals:
              - remote_ip: { address_prefix: 203.0.113.66, prefix_len: 32 }
  - name: envoy.filters.http.router
    typed_config:
      "@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router
```

### Application middleware

Without a proxy you control, poll the JSON feed from the application. A Node example with no
dependencies:

```ts
import { BlockList, isIPv6 } from 'node:net';

let blocked = new BlockList();
let etag = '';

async function refresh() {
  const res = await fetch(`${process.env.OPSVORN_URL}/appsec/v1/denylist?format=json`, {
    headers: { authorization: `Bearer ${process.env.OPSVORN_API_KEY}`, ...(etag && { 'if-none-match': etag }) },
  });
  if (res.status !== 200) return; // 304: unchanged
  etag = res.headers.get('etag') ?? '';
  const { entries } = (await res.json()) as { entries: Array<{ value: string }> };
  const next = new BlockList();
  for (const { value } of entries) {
    const [addr, prefix] = value.split('/');
    const type = isIPv6(addr) ? 'ipv6' : 'ipv4';
    next.addSubnet(addr, Number(prefix ?? (type === 'ipv6' ? 128 : 32)), type);
  }
  blocked = next;
}
await refresh();
setInterval(() => refresh().catch(() => {}), 30_000);

/** True when the client address is on the denylist; answer 403. */
export function isDenied(ip: string): boolean {
  const addr = ip.replace(/^::ffff:/, '');
  return blocked.check(addr, isIPv6(addr) ? 'ipv6' : 'ipv4');
}
```

The JSON form is `{enabled, version, generatedAt, entries: [{value, expiresAt}]}`. `text` is one
value per line, and `haproxy` is the same with a comment header.

## IaC and secret scans

`POST /api/v1/appsec/scans` scans one file:

```sh
# Kubernetes manifests (multi-document YAML or JSON) and Dockerfiles
curl -fsS -X POST -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'content-type: application/octet-stream' --data-binary @k8s/deployment.yaml \
  "$OPSVORN_URL/api/v1/appsec/scans?kind=iac&service=checkout&filename=k8s/deployment.yaml&source=ci"

# Terraform: scan the plan, which has every module and variable resolved
terraform show -json plan.out > plan.json
curl -fsS -X POST -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'content-type: application/octet-stream' --data-binary @plan.json \
  "$OPSVORN_URL/api/v1/appsec/scans?kind=iac&service=payments&filename=infra/plan.json&source=ci"

# Secrets in any text file
curl -fsS -X POST -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'content-type: application/octet-stream' --data-binary @config/settings.py \
  "$OPSVORN_URL/api/v1/appsec/scans?kind=secrets&service=search&filename=config/settings.py&source=ci"
```

The IaC format (`kubernetes`, `terraform-plan`, `dockerfile`) is detected from the file name and
content, or set with `format`. `source=ci` (or `api`) labels the scan in the Recent scans list. Each scan reconciles the findings of its (service, file): issues
that are gone become fixed. Files are limited to 10 MB.

IaC rules (each with a remediation in the UI):

| Rule | Severity | Title |
| --- | --- | --- |
| `K8S-PRIVILEGED` | critical | Privileged container |
| `K8S-HOST-NAMESPACE` | high | Pod shares host namespaces |
| `K8S-HOSTPATH` | high | hostPath volume |
| `K8S-RUN-AS-ROOT` | medium | Container may run as root |
| `K8S-PRIV-ESCALATION` | medium | Privilege escalation allowed |
| `K8S-CAPABILITIES` | high | Dangerous capabilities added |
| `K8S-NO-LIMITS` | low | No CPU or memory limits |
| `K8S-LATEST-TAG` | low | Image uses latest or no tag |
| `K8S-WRITABLE-ROOT-FS` | low | Writable root filesystem |
| `K8S-ENV-SECRET` | high | Secret in plain environment variable |
| `K8S-RBAC-WILDCARD` | high | RBAC role grants every verb on every resource |
| `K8S-CLUSTER-ADMIN` | high | Binding to cluster-admin |
| `K8S-LB-OPEN` | low | LoadBalancer service open to the internet |
| `TF-S3-PUBLIC-ACL` | high | S3 bucket with a public ACL |
| `TF-S3-PUBLIC-ACCESS-BLOCK` | medium | S3 public access block disabled |
| `TF-S3-PUBLIC-POLICY` | high | S3 bucket policy allows everyone |
| `TF-SG-OPEN` | high | Security group open to the internet on a sensitive port |
| `TF-DB-PUBLIC` | high | Database publicly accessible |
| `TF-DB-UNENCRYPTED` | medium | Database storage not encrypted |
| `TF-EBS-UNENCRYPTED` | medium | EBS volume not encrypted |
| `TF-IAM-WILDCARD` | high | IAM policy allows every action on every resource |
| `TF-GCS-PUBLIC` | high | Cloud Storage bucket readable by everyone |
| `TF-GCP-FIREWALL-OPEN` | high | GCP firewall open to the internet on a sensitive port |
| `TF-AZURE-STORAGE-PUBLIC` | high | Azure storage allows public blob access |
| `TF-AZURE-TLS` | medium | Azure storage accepts TLS older than 1.2 |
| `TF-AZURE-NSG-OPEN` | high | Network security rule open to the internet on a sensitive port |
| `TF-LB-HTTP` | low | Load balancer listener serves plain HTTP |
| `TF-CLOUDTRAIL-VALIDATION` | low | CloudTrail log file validation disabled |
| `DF-ROOT-USER` | medium | Image runs as root |
| `DF-LATEST-TAG` | low | Base image uses latest or no tag |
| `DF-ADD-URL` | low | ADD downloads from a URL |
| `DF-CURL-PIPE-SHELL` | medium | Remote script piped to a shell |
| `DF-SECRET-ENV` | high | Secret baked into the image (`ENV` or `ARG`) |

Secret rules cover:

- AWS access key ids and secret keys
- GitHub, GitLab and Slack tokens, Slack webhooks
- Stripe live and test keys
- Google API keys and service account keys
- private keys and JWTs
- npm tokens and `.npmrc` credentials
- SendGrid, Twilio, OpenAI and Anthropic keys
- Opsvorn API and ingest keys
- credentials in URLs
- high-entropy generic secrets (at least 3.5 bits of entropy per character)

Only a redacted preview and a fingerprint are stored, never the secret.

## CVE notices

In **App & API security → CVE notices**, an administrator can enable notifications for
published CVEs in the workspace's OSV advisory catalog. No new outbound feed is enabled.
In offline mode, notices use only advisories already imported. A bulletin does not indicate
that a particular system is affected.

Set a severity threshold (default **High**, or **All** to include unscored entries).
Optional keywords match any part of the CVE ID or advisory title, ignoring case; an empty
list matches all titles. **Preview CVE notices** shows the total and up to ten current
matches, including previously sent IDs, without sending anything. Select one or more
enabled email, SMS, chat or webhook channels and save. Use consenting recipients only:
SMS charges may apply. Voice and paging-only channels are not available.

The first check includes the preceding seven days of publications. Later checks use the
same rolling window. Withdrawn, future and undated advisories are excluded. The leader
queues up to five new IDs in one message per channel per check, highest severity first.
The dispatcher retries failed requests up to three total attempts. An ID already queued
for a channel, including an alias on another advisory, does not queue again. Disabling
the watch or removing a destination stops further sends, including pending retries.
Messages contain CVE IDs and reference links, not package inventories or application data.

## Weekly digest

When enabled, the digest goes to the selected channels once a week at the configured hour. It
contains:

- open findings by severity, with the week's new and fixed counts
- the top critical and high vulnerabilities, with reachability, affected services and the fix
- attack signals by rule, attack attempts and blocked addresses
- API posture: endpoints, shadow, zombie, unauthenticated and PII counts

**Preview** shows it, and **Send now** delivers it at once (`GET /digest/preview`,
`POST /digest/send`).

## Background work and retention

These loops run on the leader only:

| Loop | Interval | Does |
| --- | --- | --- |
| `appsec-scan` | 30 s | Spans and logs: runtime packages, endpoints, attack events, signals |
| housekeeping | 1 min | Expires risk acceptances, auto-resolves quiet signals, prunes the denylist |
| retention | 1 h | Deletes attack events and closed signals after 30 days and endpoints unseen for 90 days; keeps 20 SBOMs per (service, manifest) |
| `appsec-osv` | 6 h | Refreshes OSV results and matches every service again (online mode) |
| `appsec-cve-notices` | 15 min | Queues recent published CVE notices for opted-in channels |
| `appsec-digest` | 15 min | Sends the digest when it is due |

`POST /api/v1/appsec/scanner/run` (admin) runs the scanner now.

## API

All routes are under `/api/v1`, except the edge feed. Reads need the viewer role. Uploads, triage
and the denylist need responder. Settings changes, sending the digest, OSV import and sync, and
manual scanner runs need admin.

| Route | What |
| --- | --- |
| `GET /appsec/overview` | Posture, trend, services, live attacks, API and SBOM totals |
| `GET`, `PUT /appsec/settings` | Settings with OSV, scanner and digest status |
| `POST /appsec/cve-notices/preview` | Admin: preview `{ minSeverity, keywords }` without notifying anyone |
| `POST /appsec/sbom`, `POST /appsec/sboms` | Upload a manifest (raw body or `{content}` envelope) |
| `GET /appsec/sboms?service&current` | SBOMs |
| `GET`, `DELETE /appsec/sboms/:id` | One SBOM with its packages |
| `POST /appsec/services/:service/rescan` | Match a service's current SBOMs again |
| `GET /appsec/libraries?q&ecosystem&service&license&vulnerable&direct` | Packages across services |
| `GET /appsec/licenses` | License totals and policy verdicts |
| `GET /appsec/runtime-dependencies?service` | Packages seen loaded at runtime |
| `GET /appsec/vulnerabilities/:id` | One advisory (OSV id or alias) and the services it affects |
| `POST /appsec/osv/import`, `POST /appsec/osv/sync` | Import an OSV dump; refresh from OSV.dev |
| `GET /appsec/findings?kind&status&severity&service&team&ecosystem&reachable&assignee&rule&q&sort&limit&offset` | Findings. `status` takes a comma-separated list, `assignee` takes `me` or a user id, `sort` is one of `severity`, `score`, `first_seen`, `last_seen`, `service`. |
| `GET`, `PATCH /appsec/findings/:id` | One finding; `{status, reason, until, assigneeId}` |
| `POST /appsec/findings/bulk` | `{ids, status?, reason?, until?, assigneeId?}` |
| `POST /appsec/findings/:id/case` | Open a case from a finding |
| `GET /appsec/api/endpoints?service&status&tag&q` | The API inventory |
| `GET /appsec/api/specs`; `GET`, `PUT`, `DELETE /appsec/api/specs/:service` | OpenAPI specs |
| `GET /appsec/signals?status&rule&severity&service&ip&q&from&to` | Signals |
| `GET`, `PATCH /appsec/signals/:id` | One signal with its attempts; `{status, note}` |
| `POST /appsec/signals/:id/block` | Block the signal's address; `{minutes?, reason?}` |
| `GET /appsec/attacks?from&to&rule&ip&service&signal&limit&before` | Attack attempts (default 24 hours, up to 31 days) |
| `GET /appsec/attacks/stats` | Attempts over time and by rule, top addresses, services and endpoints |
| `GET /appsec/ips/:ip` | One address |
| `GET /appsec/rules`, `POST /appsec/rules/test` | Rules; test a sample request |
| `GET`, `POST /appsec/denylist` | Entries; add `{value or values[], reason, minutes or expiresAt}` |
| `PATCH`, `DELETE /appsec/denylist/:id` | Change or remove an entry |
| `GET /appsec/denylist/export?format=` | The feed documents for signed-in users |
| `POST /appsec/scans`, `GET /appsec/scans?kind` | Run an IaC or secret scan; scan history |
| `POST /appsec/scanner/run` | Run the telemetry scanner now |
| `GET /appsec/digest/preview`, `POST /appsec/digest/send` | The weekly digest |
| `GET /appsec/v1/denylist?format=` (root path) | The edge feed |

Uploads, triage, settings, specs and denylist changes are written to the audit log.

## Limits and known gaps

- **Scanner timing.** The scanner follows a watermark. Spans that arrive more than two minutes late
  or are backfilled are skipped. Logs that belong to a span or are older than 24 hours are skipped.
- **Detection state.** Login behaviour is tracked in memory on the leader and starts empty after a
  failover.
- **Header capture.** Telling authenticated from unauthenticated requests needs request header
  capture (`http.request.header.*`). Without it, `unauthenticated` comes from the spec only.
- **Spoofable client addresses.** `X-Forwarded-For` is trusted. Strip it at your edge so clients
  cannot choose the address that gets blocked.
- **Matching coverage.** CVSS v4 severities are estimated, and the Maven comparator covers common
  qualifiers only. Zip64 OSV archives are not supported. OS packages (deb, rpm, apk) in SBOMs are
  listed but not matched.
- **Reachability.** Reachability is per package, not per version or vulnerable function. Java and
  Go HTTP instrumentation scopes are not mapped to packages yet.
- **Separate workflows.** Marking a signal false positive does not lift a block it caused. Setting a
  signal `in_progress` does not acknowledge its alert. Signals and findings are not linked.
- **Cases.** Opening a case from a finding needs the cases area (501 otherwise) and at least one
  case project (409 otherwise).
