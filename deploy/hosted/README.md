# Hosted organizations

Most teams need one Opsvorn server; see the [self-hosting guide](../../docs/self-hosting.md). This
directory is for running Opsvorn for several separate organizations behind one domain. People pick a
workspace address, verify their work email and set an owner password, and don't install a server.
The **Opsvorn Agent** is an optional telemetry collector for their cloud workloads.

## Deployment boundary

Run one always-on registration gateway and a pool of private workers. Each worker has **one
organization**, its own process, PostgreSQL database, signing secret, engine and persistent
artifact volume. Do not share a worker, a database, writable storage or a signing key across
organizations. The gateway is the only ingress; organization names are not used to construct
database names, filesystem paths or upstream destinations.

The included `compose.yaml` starts a two-workspace pool on one host. It binds the gateway to
`127.0.0.1:3080`. Supply these settings through the deployment secret store or an untracked
environment file outside the build context:

| Variable | Value |
| --- | --- |
| `OPSVORN_HOSTED_ORIGIN` | `https://opsvorn.com` (no path); HTTP is allowed only under `.localhost` for tests |
| `OPSVORN_KEY_A`, `OPSVORN_KEY_B` | Different random worker keys, at least 32 URL-safe characters each |
| `OPSVORN_DB_A`, `OPSVORN_DB_B` | Two other, independently generated URL-safe database passwords |
| `OPSVORN_SIGNUP_SMTP_URL` | Authenticated `smtps://` URL, with credentials URL-encoded |
| `OPSVORN_SIGNUP_FROM` | Sender address verified with the mail provider |
| `OPSVORN_MAIL_URL` | Authenticated `smtps://` URL that workers use to send customers' email |
| `OPSVORN_MAIL_FROM` | Verified sender of customers' email, for example `Opsvorn <alerts@mail.opsvorn.com>` |

Generate each secret independently, for example with `openssl rand -hex 32`. Never set a
shared `OPSVORN_SECRET` or bootstrap administrator on a worker.

Workers send alerts, reports, invitations and status page updates through `OPSVORN_MAIL_URL`
until an organization connects its own mail server. Use a credential that can only send, from
a separate subdomain, so a complaint about customer email can't affect registration mail.
Each organization can send 2,000 emails a day. Pages to on-call people don't count and are
never held back.

```sh
docker compose -f deploy/hosted/compose.yaml --env-file /etc/opsvorn/hosted.env config --quiet
docker compose -f deploy/hosted/compose.yaml --env-file /etc/opsvorn/hosted.env build gateway
docker compose -f deploy/hosted/compose.yaml --env-file /etc/opsvorn/hosted.env up -d
```

For a managed container platform, use `pnpm build` and `pnpm build:site`. Start each worker
with `pnpm start` and its own `OPSVORN_SLOT_KEY`, `OPSVORN_HOSTED_ORIGIN`, `DATABASE_URL` and
`OPSVORN_DATA_DIR`. Start the gateway with `pnpm start:hosted`, the origin and registration
mail settings, and `OPSVORN_SLOTS` (a JSON array of `{ "url": "...", "key": "..." }`).
Use HTTPS between hosts. Plain worker HTTP is intended only for loopback and isolated
`worker-*` container networks on a single machine. There must be just one active gateway.
Give the gateway access to each worker, but do not expose worker ports to the internet.

## Ingress and launch

1. Use a production-eligible host with persistent storage. Apply network egress controls,
   resource limits, backups and monitoring per worker. Deny access from customer workloads
   to management networks, cloud metadata and other workers. The container example is a
   starting topology, not a substitute for those controls. See [Outbound guard](#outbound-guard)
   for what the worker refuses by itself.
2. Terminate TLS at a trusted edge for the apex and `*.opsvorn.com`. Preserve `Host` exactly,
   replace any client forwarding headers with the verified client address, and support streaming
   responses. Only set `OPSVORN_TRUST_EDGE=true` behind that edge. A single wildcard DNS
   record covers organizations; never create DNS records per signup. Leave mail and unrelated
   records intact.
3. Route the apex and the wildcard to the gateway. It serves the website from
   `apps/web/site/dist` (run `pnpm build:site` first) and adds registration to it. Existing explicit
   names such as `www` take precedence.
4. Open `/signup`, verify the emailed code, follow the workspace link and sign in. Confirm
   `https://<slug>.opsvorn.com/api/v1/auth/status` reports `setupRequired: false`. Unknown
   addresses must not open first-owner setup. Configure actual delivery providers separately.

## Status pages on customers' domains

An organization can serve a status page at its own name, such as `status.acme.com`. It adds a CNAME
to `opsvorn.example.com` and a TXT record, and its worker verifies them. The gateway then sends that
host to the worker. Other unknown hosts get a 404.

The edge needs a certificate for each of these names. Issue them on demand and let the edge ask
first, so nobody can request certificates for other names. The gateway answers 200 for verified
domains and 404 otherwise:

```caddyfile
{
  on_demand_tls {
    ask http://127.0.0.1:3080/api/v1/public/status-domains/allowed
  }
}

https:// {
  tls {
    on_demand
  }
  reverse_proxy 127.0.0.1:3080
}
```

Keep the wildcard certificate for `*.opsvorn.com` in its own site block.

## Outbound guard

A worker with `OPSVORN_HOSTED_ORIGIN` opens connections only to public addresses, except to its own
database, DNS server and cloud credential endpoint. This covers checks, browsers, bots, load tests,
scraping, polling and every address a customer can enter. Names are checked when they are resolved,
so a public name that points to a private address is refused too. Customers reach private systems
through a private location or the Opsvorn Agent.

- Browser processes send all traffic through a local relay with the same rules, and get no
  worker settings in their environment.
- Playwright and k6 scripts are refused on the worker. They run only on private locations.
- A mail relay a customer configures needs a public address.

The guard works inside the worker process. It doesn't replace network isolation: a flaw in a browser
or a parser could bypass it. Keep the egress controls of step 1.

## Capacity and recovery

The gateway verifies the worker assignments on startup and before allocating a workspace.
Provisioning runs serially. The worker creates the owner, default service and organization
record together in one database transaction. The assignment survives restarts. An inactive
worker never opens setup, and an assigned worker refuses another claim. If every worker is
occupied, registration closes rather than sharing data. Add fresh isolated worker/database
pairs to the pool and restart the gateway for more capacity. Never remove an assigned worker
from the registry to free its name. Restore its database and artifacts together.

Pending verification challenges last ten minutes, allow five guesses, and expire on gateway
restart; users can request a new code. A gateway restart does not invalidate workspace
sessions. No session cookie is shared across subdomains.
