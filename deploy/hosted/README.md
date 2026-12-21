# Hosted organizations

Opsvorn runs the service. Customers pick a workspace address, verify their work email and set an
owner password. They don't install a server. The **Opsvorn Agent** is an optional telemetry
collector for their cloud workloads.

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

Generate each secret independently, for example with `openssl rand -hex 32`. Never set a
shared `VIGIL_SECRET` or bootstrap administrator on a worker. Registration mail is separate
from customer notification credentials.

```sh
docker compose -f deploy/hosted/compose.yaml --env-file /etc/opsvorn/hosted.env config --quiet
docker compose -f deploy/hosted/compose.yaml --env-file /etc/opsvorn/hosted.env build gateway
docker compose -f deploy/hosted/compose.yaml --env-file /etc/opsvorn/hosted.env up -d
```

For a managed container platform, use `pnpm build` and `pnpm build:site`. Start each worker
with `pnpm start` and its own `OPSVORN_SLOT_KEY`, `OPSVORN_HOSTED_ORIGIN`, `DATABASE_URL` and
`VIGIL_DATA_DIR`. Start the gateway with `pnpm start:hosted`, the origin and registration
mail settings, and `OPSVORN_SLOTS` (a JSON array of `{ "url": "...", "key": "..." }`).
Use HTTPS between hosts. Plain worker HTTP is intended only for loopback and isolated
`worker-*` container networks on a single machine. There must be just one active gateway.
Give the gateway access to each worker, but do not expose worker ports to the internet.

## Ingress and launch

1. Use a production-eligible host with persistent storage. Apply network egress controls,
   resource limits, backups and monitoring per worker. Deny access from customer workloads
   to management networks, cloud metadata and other workers. Disable or isolate arbitrary
   browser scripts, plugins and runners before admitting untrusted customers. The container
   example is a starting topology, not a substitute for those controls.
2. Terminate TLS at a trusted edge for the apex and `*.opsvorn.com`. Preserve `Host` exactly,
   replace any client forwarding headers with the verified client address, and support streaming
   responses. Only set `OPSVORN_TRUST_EDGE=true` behind that edge. A single wildcard DNS
   record covers organizations; never create DNS records per signup. Leave mail and unrelated
   records intact.
3. Either route the apex and wildcard to the gateway, or keep a separate commercial-capable
   public site and send `accounts.opsvorn.com` and the wildcard to the gateway. Existing explicit
   names such as `www` take precedence. For split hosting, verify the gateway and wildcard
   certificate first, then publish `OPSVORN_ACCOUNTS_READY=true pnpm build:site`. By default,
   static `hosting.json` is in preview mode and accepts no registrations or passwords.
4. Open `/signup`, verify the emailed code, follow the workspace link and sign in. Confirm
   `https://<slug>.opsvorn.com/api/v1/auth/status` reports `setupRequired: false`. Unknown
   addresses must not open first-owner setup. Configure actual delivery providers separately.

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

## Rates

`apps/server/src/shared/hosting.ts` defines both plans. Free is a fixed $0/month estimate for
one on-call user, one host and 1 GB of logs. Both the gateway and worker reject a Free signup
with a different allocation. Existing estimates and registrations without a tier remain Team.
The public calculator uses `?tier=free` or the Team billing cycle and unit quantities.

Show only Opsvorn rates to customers. The internal Team benchmark for an on-call
and incidents seat is [PagerDuty Professional](https://www.pagerduty.com/pricing/);
the remaining units use the corresponding [Datadog list rates](https://www.datadoghq.com/pricing/list/).
Source snapshot: December 21, 2026. The discount is 39% for the same unit and billing period,
not a claim of identical features or savings on an entire customer bill. The server recomputes
the estimate from quantities. Registration saves the selected billing period and estimate; it
does not take payment, enforce usage limits or generate invoices.
