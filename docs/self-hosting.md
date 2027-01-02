# Self-hosting

Opsvorn is one server and one PostgreSQL database. This page covers installing it, putting it on your own address, keeping it safe, backing it up and upgrading it.

- [What you need](#what-you-need)
- [Docker Compose](#docker-compose)
- [Kubernetes](#kubernetes)
- [From source](#from-source)
- [HTTPS and your own address](#https-and-your-own-address)
- [The secret key](#the-secret-key)
- [Email](#email)
- [Backup and restore](#backup-and-restore)
- [Upgrading](#upgrading)
- [Private runners](#private-runners)
- [Several instances](#several-instances)
- [Sizing and retention](#sizing-and-retention)
- [Monitoring Opsvorn itself](#monitoring-opsvorn-itself)
- [Network access](#network-access)
- [Security](#security)
- [All settings](#all-settings)
- [Known limitations](#known-limitations)
- [Problems](#problems)

## What you need

Two CPU cores and 4 GB of memory are enough to start. An idle installation uses about 500 MB, including the database. The rest is for telemetry and browser checks, which run Chromium.

| Way to run it | You need |
|---|---|
| Docker Compose | Docker with the Compose plugin |
| Kubernetes | Kubernetes 1.26 or later and Helm 3 |
| From source | Node.js 20.19 or later, pnpm and PostgreSQL 14 or later |

Opsvorn sends nothing home: no usage statistics, no licence check and no update check.

## Docker Compose

1. Get the Compose file.

   ```bash
   mkdir opsvorn && cd opsvorn
   curl -fsSLO https://github.com/adeshinabtm/opsvorn/releases/latest/download/docker-compose.yml
   ```

2. Create a file called `.env` next to `docker-compose.yml`. Do this before the first start: PostgreSQL only takes the password when its volume is created. Make each random value with `openssl rand -hex 32`.

   ```bash
   OPSVORN_BASE_URL=http://localhost:3000
   OPSVORN_SECRET=<a random value>
   POSTGRES_PASSWORD=<another random value>
   ```

   Keep a copy of `OPSVORN_SECRET` somewhere safe.

3. Start it. The first start downloads about 500 MB.

   ```bash
   docker compose up -d
   ```

4. Open http://localhost:3000 and create the first account.

To change the database password later, change it in PostgreSQL first, then in `.env`:

```bash
docker compose exec postgres psql -U opsvorn -c "alter user opsvorn password 'new-password'"
docker compose up -d
```

`OPSVORN_HTTP_PORT` publishes another port than 3000. `OPSVORN_VERSION=0.3.1` stays on one version instead of the latest.

If you run PostgreSQL in your own container, give it at least 256 MiB of shared memory (`--shm-size=256m`): Docker's default 64 MiB can fail parallel queries on large tables. Existing Compose users need the new `docker-compose.yml` to get this; recreate PostgreSQL with `docker compose up -d --force-recreate postgres` (the data volume is kept).

To run your own changes, start it from a copy of the source code with `docker compose up -d --build`.

### Check the installation

`deploy/check-install.mjs` proves that a **new, empty** installation works: it creates an account, sends logs, metrics and traces, runs HTTP, ping and browser checks, pages someone and downloads the agent. It needs Node.js 20 or later.

```bash
curl -fsSLO https://raw.githubusercontent.com/adeshinabtm/opsvorn/main/deploy/check-install.mjs
node check-install.mjs http://localhost:3000
```

It leaves the account `check@example.com` and its test data behind, so use it on a trial installation.

### Without PostgreSQL

For a trial, the image can also keep an embedded database in its `/data` volume. It allows one instance only and is slower with a lot of telemetry.

```bash
docker run -d -p 3000:3000 -v opsvorn-data:/data -e OPSVORN_BASE_URL=http://localhost:3000 ghcr.io/adeshinabtm/opsvorn
```

## Kubernetes

The chart in [`deploy/helm/opsvorn`](../deploy/helm/opsvorn) runs Opsvorn, and a small PostgreSQL if you don't bring your own. It uses the image published with each release:

```bash
helm install opsvorn oci://ghcr.io/adeshinabtm/charts/opsvorn \
  --namespace opsvorn --create-namespace \
  --set baseUrl=https://opsvorn.example.com \
  --set postgresql.enabled=true
```

For anything important, use a managed PostgreSQL. Put its connection string in a Secret:

```bash
kubectl -n opsvorn create secret generic opsvorn-database \
  --from-literal=url='postgres://user:password@host:5432/opsvorn'

helm install opsvorn oci://ghcr.io/adeshinabtm/charts/opsvorn --namespace opsvorn \
  --set baseUrl=https://opsvorn.example.com \
  --set database.existingSecret=opsvorn-database
```

The [chart's README](../deploy/helm/opsvorn/README.md) explains ingress, resources, the secret key and how to use your own build. To *monitor* a cluster, install [`opsvorn-k8s`](../deploy/helm/opsvorn-k8s) as well.

## From source

```bash
pnpm install
pnpm build
DATABASE_URL=postgres://opsvorn:password@localhost:5432/opsvorn pnpm start
```

Without `DATABASE_URL`, Opsvorn keeps an embedded database in `apps/server/data`.

Browser checks need Chromium. Install one with `pnpm --filter @opsvorn/server exec playwright-core install chromium`, or point `OPSVORN_BROWSER_PATH` at a Chrome or Chromium you already have.

## HTTPS and your own address

Put a reverse proxy in front of port 3000 and set `OPSVORN_BASE_URL` to the public address. Links in notifications use it, and browsers need HTTPS for push notifications.

This is a complete configuration for [Caddy](https://caddyserver.com), which requests and renews the certificate by itself:

```caddyfile
opsvorn.example.com {
  reverse_proxy localhost:3000
}
```

With nginx, keep event streams open and allow large uploads:

```nginx
location / {
  proxy_pass http://localhost:3000;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;
  proxy_read_timeout 1h;
  client_max_body_size 64m;
}
```

Changes are accepted only when the browser's `Origin` matches `X-Forwarded-Host`, or `Host` when the proxy doesn't send it. Set `OPSVORN_TRUST_PROXY` to the number of proxies or their addresses if Opsvorn can also be reached without them.

## The secret key

`OPSVORN_SECRET` signs sessions and links, and encrypts credentials in the database:

- notification channels and personal contact methods (every field except the phone number, which incoming texts are matched by)
- passwords, tokens, secret headers and variables of monitors and synthetic tests
- mail server, Twilio and other passwords and keys in Settings
- cloud accounts, database connections, webhooks, repository tokens, workflow connections, single sign-on and two-factor secrets

Phone numbers, names, monitor addresses, configuration and telemetry aren't encrypted. Use disk or volume encryption if you need that.

**Set it yourself.** Without `OPSVORN_SECRET`, Opsvorn generates a secret and keeps it in the database. Somebody who gets a copy of that database then has everything needed to read the credentials.

**Adding it later** is safe. Restart with `OPSVORN_SECRET` set: existing credentials are encrypted, and what was sealed with the generated secret stays readable. People have to sign in again.

**Changing it:** keep the old value next to the new one, and leave it there. Credentials that you don't save again remain encrypted with it.

```bash
OPSVORN_SECRET=<the new value>
OPSVORN_PREVIOUS_SECRET=<the old value>
```

**If it is lost,** Opsvorn refuses to start and says so, rather than running with broken credentials. Set `OPSVORN_SECRET_LOST=true` for one start. Everything else is kept, and the saved passwords, tokens and keys have to be entered again. An administrator has to reset two-factor sign-in for the people who use it.

## Email

Open **Settings → General → Email** and enter your mail server, then send yourself a test. Invitations, password links, reports and email alerts use it.

To create the owner account without the setup screen, start an empty installation with `OPSVORN_ADMIN_EMAIL` and `OPSVORN_ADMIN_PASSWORD`.

## Backup and restore

Everything lives in PostgreSQL. Screenshots of browser checks are files in the `/data` volume and are deleted after 30 days at most, so most people don't back them up.

Back up every night, and copy the file to another machine:

```bash
docker compose exec -T postgres pg_dump -U opsvorn -Fc opsvorn > opsvorn.dump
```

Restore into an empty installation. Use the same `OPSVORN_SECRET` as before:

```bash
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U opsvorn -d opsvorn --clean --if-exists < opsvorn.dump
docker compose up -d
```

Try this once on another machine before you need it.

## Upgrading

Read the [release notes](../CHANGELOG.md), take a backup, then:

```bash
docker compose pull
docker compose up -d
```

On Kubernetes, with Helm 3.14 or later:

```bash
helm upgrade opsvorn oci://ghcr.io/adeshinabtm/charts/opsvorn --namespace opsvorn --reset-then-reuse-values
```

Opsvorn updates its database when it starts. To go back to an older version, restore the backup you took: an older version can't read a newer database.

## Private runners

A runner checks addresses that only your own network can reach. It connects to Opsvorn, so nothing has to be opened towards it.

Create a location under **Locations**, copy its token and start the runner on any machine with Docker:

```bash
OPSVORN_RUNNER_TOKEN=vgr_… docker compose --profile runner up -d runner
```

The Locations page has commands for other machines too. [Private locations and runners](runners.md) has the rest: settings, what else a runner can do, and what to check when it stays offline.

## Several instances

- Point them all at the same PostgreSQL and give them the same `OPSVORN_SECRET`.
- One instance becomes the leader through a PostgreSQL advisory lock and runs checks, alerts and escalation. If it shuts down, another takes over within seconds. If its machine fails or freezes, that takes about 35 seconds.
- Every instance serves the UI and the API, but runner traffic (`/api/v1/runner/*`) has to reach the leader, because the job queue is in its memory. Others answer 503, and the runner tries again every second.
- For a steady setup, send `/api/v1/runner/` to a pool of servers that is health-checked with `GET /api/v1/health?leader=1`, which answers 200 only on the leader.
- The embedded database works with one instance only.

## Sizing and retention

Telemetry decides how much disk you need. PostgreSQL holds it compressed, and Opsvorn deletes it when its retention ends. Set how long to keep logs, metrics, traces and the rest under **Data sources → Retention**, and follow the volume of each source on the **Usage** page.

`OPSVORN_RETENTION_DAYS` sets how long check results are kept.

As a guide, this is what one laptop did (Apple M1 Pro, 8 cores, 16 GB of memory), with the server and PostgreSQL on the same machine and eight clients that each sent one kind of data as fast as it was accepted:

| | Accepted per second | Disk per million, with indexes |
|---|---|---|
| Logs of about 570 bytes | 11,400 | 1.1 GB |
| Spans | 8,300 | 0.75 GB |
| Metric points | 26,400 | 0.13 GB |

In a day with 2.7 million logs, the newest errors of a service took 16 ms to find. A phrase or an attribute value took 2 to 3 seconds the first time and less than half a second after that. The server process used at most 1 GB of memory.

Measure your own hardware with an empty database:

```bash
DATABASE_URL=postgres://localhost/opsvorn_bench pnpm --filter @opsvorn/server exec tsx scripts/bench-intake.ts
```

If the server becomes slow, look at PostgreSQL first. Give it more memory (`shared_buffers`), faster disks or its own machine. Browser checks use the most memory on the Opsvorn side: `OPSVORN_MAX_CONCURRENT_BROWSERS` limits them, and private runners move them elsewhere.

## Monitoring Opsvorn itself

- Probe `/healthz` from outside.
- Scrape `/api/v1/metrics` with Prometheus. `OPSVORN_METRICS_TOKEN` protects it.
- An alerting system can't page you about its own outage. Use a heartbeat on a second Opsvorn, or any external service, as a dead man's switch.

## Network access

| Direction | Port | For |
|---|---|---|
| In | 3000, through your proxy | UI, API, telemetry, agents and runners |
| Out | 443 and others | Checks, notification providers and cloud APIs you connect |

HTTP, API and browser checks can reach whatever the server can reach, including internal addresses. Only give the Responder role to people you trust with that, or run checks on a runner in a restricted network. `OPSVORN_OUTBOUND_PRIVATE=deny` stops connectors and workflow steps from calling private networks.

## Security

- Passwords are stored as scrypt hashes. Changing one signs out that person's other sessions.
- Session cookies are signed, `HttpOnly` and `SameSite=Lax`, and writes from other sites are refused.
- Nobody can give a role above their own, only owners can change owners, and the last owner can't be removed.
- Tokens, passwords and keys of integrations are encrypted in the database when you set `OPSVORN_SECRET`, and the API masks them even for administrators.
- Acknowledge links in messages are signed, expire, and act only after a confirmation. Calls and texts are checked against Twilio's request signature, for which `OPSVORN_BASE_URL` must be right.
- Only administrators can save browser tests written as scripts, because a script runs any code on the machine that does the check.
- Connectors and workflow steps never call cloud metadata addresses, however the address is written or resolved. `OPSVORN_OUTBOUND_PRIVATE=deny` keeps them off private networks as well.

Two-factor sign-in, single sign-on, SCIM, roles and the audit trail are described in [Identity, access and audit](platform.md). Report a vulnerability as described in [SECURITY.md](../SECURITY.md).

## All settings

Identical telemetry charts briefly share their work. Charts with many group values compute the top
groups first and read timeseries only for those groups, so large sets of users or addresses do not
fill PostgreSQL temporary storage. The probe reads at most 50,000 recent rows before applying filters.
Query monitors use exact, fresh windows; connection waits are shown separately when they reach one second.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. |
| `OPSVORN_BASE_URL` | `http://localhost:$PORT` | Public URL. Used in notification links, ack links, push URLs, iCal feeds and Twilio signature checks. **Set this in production.** |
| `DATABASE_URL` | – | Postgres connection string. When unset, the embedded PGlite database in `OPSVORN_DATA_DIR` is used. |
| `OPSVORN_DB_POOL_MAX` | `10` | Operational PostgreSQL connections (1–100), shared by dashboards, searches, intake and background work. The last two are reserved for paging and the leader when available; below five, lanes share capacity without individual minimums. If core still has no connection after a full second, a running interactive read can be cancelled as a last resort; another can be cancelled after two seconds if needed. Intake and monitors are not cancelled for capacity. |
| `OPSVORN_QUERY_TIMEOUT_MS` | `120000` | Dashboard, report and search statement time limit in milliseconds; `0` disables it. `OPSVORN_READ_TIMEOUT_MS` and `OPSVORN_SEARCH_TIMEOUT_MS` are older aliases. Paging and intake are unaffected. Lost PostgreSQL cancels are retried, and a connection is not reused while a cancel is in flight. |
| `OPSVORN_DATA_DIR` | `apps/server/data` | Embedded database and browser-check artifacts (screenshots). `:memory:` keeps everything in memory. |
| `OPSVORN_SECRET` | auto-generated | Signs sessions and acknowledge links, and encrypts saved credentials. When unset, a random one is generated and kept in the database. See [The secret key](#the-secret-key). |
| `OPSVORN_PREVIOUS_SECRET` | – | Secrets used before the current one, comma-separated, so that credentials encrypted with them can still be opened. |
| `OPSVORN_SECRET_LOST` | `false` | `true` starts Opsvorn although saved credentials can't be decrypted any more. They come back empty. |
| `OPSVORN_ADMIN_EMAIL` / `OPSVORN_ADMIN_PASSWORD` | – | Create the owner account on first start instead of using the setup screen. |
| `OPSVORN_ENGINE` | `true` | `false` serves the API and UI only, with no checks, escalation or notifications. |
| `OPSVORN_LOCATION_ID` / `OPSVORN_LOCATION_NAME` | `local` / `Local (server)` | Identity of the server's built-in location. |
| `OPSVORN_MAX_CONCURRENT_CHECKS` | `50` | Checks the server runs in parallel. |
| `OPSVORN_MAX_CONCURRENT_BROWSERS` | `2` | Browser checks the server runs in parallel. Each one is a Chromium process. |
| `OPSVORN_BROWSER_PATH` | – | Path to a Chrome or Chromium binary. By default, Playwright's downloaded browser is used. |
| `OPSVORN_MIN_INTERVAL_SECONDS` | `10` | Lowest check interval users may set. |
| `OPSVORN_RETENTION_DAYS` | `90` | How long check results are kept. Artifacts are kept for at most 30 days. |
| `OPSVORN_METRICS_TOKEN` | – | When set, `/api/v1/metrics` requires `Authorization: Bearer <token>`. |
| `OPSVORN_TRUST_PROXY` | `true` | Proxies whose `X-Forwarded-*` headers are trusted for the client IP, HTTPS and host. `true` trusts every hop, `false` none, a number trusts that many hops, or give comma-separated addresses/CIDRs (e.g. `10.0.0.0/8,127.0.0.1`). Set it when Opsvorn is reachable without a proxy so clients can't spoof their IP. |
| `OPSVORN_OUTBOUND_PRIVATE` | `allow` | Whether case connectors (Jira, ServiceNow, Slack, Teams), workflow HTTP steps and RPA HTTP steps may call private networks such as loopback, `10.0.0.0/8` and `192.168.0.0/16`. `deny` (or any value other than `allow`) refuses them unless they're listed in `OPSVORN_OUTBOUND_ALLOW`. Cloud metadata and link-local addresses are always refused. |
| `OPSVORN_OUTBOUND_ALLOW` | – | With `OPSVORN_OUTBOUND_PRIVATE=deny`, comma-separated CIDRs, addresses or host names (`*.corp.example` matches subdomains) that may still be called. |
| `OPSVORN_HOST_METRICS` | `true` | `false` stops the server from reporting its own machine (CPU, memory, disk, network) under **Infrastructure**. |
| `OPSVORN_HOSTNAME` / `OPSVORN_HOST_TAGS` | `os.hostname()` / – | Name and tags (for example `env:prod,role:web`) of the machine the server or a runner reports. |
| `OPSVORN_HOST_RETENTION_DAYS` | `7` | Hosts that aren't seen for this many days are removed from the inventory. |
| `OPSVORN_WEB_DIST` | `apps/web/dist` | Where the built UI is served from. |
| `OPSVORN_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. |

Copy [.env.example](../.env.example) to `.env` to keep settings in a file. `pnpm start`, `pnpm dev` and `pnpm runner` read it from the working directory or the repository root, and Docker Compose reads it too. Variables that are already set take precedence, empty values count as unset, and an invalid number stops the server with a message that names the variable.

## Known limitations

- **Checks can reach internal addresses.** That is how Opsvorn monitors them, so there is no switch that forbids it. See [Network access](#network-access).
- **Work waiting for runners is in memory.** When the leading server restarts, it is lost and handed out again at each monitor's next interval. If a runner dies in the middle of a check, that monitor isn't checked from there again until the check's time is up.
- **Phone calls and text messages need a provider.** Paging calls and texts go through your own Twilio account, and you pay Twilio for them. Channels can also use Vonage, Plivo and Telnyx. Push notifications come from the web app installed on a phone; there are no apps in the app stores.
- **One database holds everything.** Opsvorn doesn't spread one workspace over several databases. See [Sizing and retention](#sizing-and-retention) for what one can take.

## Problems

| What you see | What to do |
|---|---|
| `password authentication failed for user "opsvorn"` | `POSTGRES_PASSWORD` changed after the first start. Put the old one back, or change it in PostgreSQL [as shown above](#docker-compose). |
| `This database holds credentials encrypted with a different OPSVORN_SECRET` | See [The secret key](#the-secret-key). |
| `Cross-origin request blocked` when saving | The proxy changes the `Host` header. Send `X-Forwarded-Host`. |
| Pages load, but don't update by themselves | The proxy buffers event streams. Turn buffering off, as in the nginx example. |
| Links in messages point to `localhost` | Set `OPSVORN_BASE_URL`. |

Still stuck? Ask in [GitHub issues](https://github.com/adeshinabtm/opsvorn/issues), or have [Cloudvorn](https://www.cloudvorn.com/contact) set it up and run it with you.
