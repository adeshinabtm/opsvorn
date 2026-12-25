# Platform: identity, access and audit

This is what a company needs to roll Opsvorn out to every team without handing everyone the keys:

- People sign in through the company **identity provider** (OpenID Connect: Okta, Microsoft Entra
  ID, Google Workspace, Auth0, Keycloak or any compliant provider). They are created on first
  sign-in, or ahead of time by **SCIM 2.0** provisioning, and they're deactivated when they leave.
- **Teams** own services, monitors, dashboards, schedules, escalation policies, SLOs and status
  pages. Each team has admins who manage the team without being workspace admins.
- **Permissions** are fine-grained. The four built-in roles map onto a catalog of 34 permissions,
  and you can define **custom roles** from any subset of it.
- **API keys** can be scoped to a few permissions, a team, an expiry date and an IP allowlist, and
  rotated without downtime. **Service accounts** own the keys that automation uses, so no
  person's account holds them.
- **Two-factor authentication** (TOTP with recovery codes) can be required for the whole
  organization. **Sessions** are listed per device and expire after idle time and a maximum
  lifetime.
- The **audit trail** records who changed what, from where and through which channel. You can
  search it, diff changes in the explorer, export it as CSV or JSON, stream it to a SIEM over
  signed webhooks or syslog, and set how long it's kept.
- An **access review** summarizes seats, 2FA and SSO adoption, stale API keys and admin activity
  for periodic reviews.

| Piece | Where |
| --- | --- |
| Permission catalog, built-in roles, API areas, team and policy types (shared with the web UI as `@shared/platform`) | `apps/server/src/shared/platform.ts` |
| Sessions, API key authentication, `requireRole` / `requirePermission`, JWT and TOTP primitives, the QR encoder | `apps/server/src/auth/` |
| Sign-in, 2FA sign-in and enrollment, personal sessions (`/api/v1/auth/*`) | `apps/server/src/api/auth.ts` |
| Members and API keys (`/api/v1/users`, `/api/v1/api-keys`) | `apps/server/src/api/users.ts` |
| OpenID Connect, SCIM, teams, audit storage and streaming, settings | `apps/server/src/platform/` |
| HTTP routes for teams, roles, service accounts, SSO, SCIM tokens, policy, audit and access review | `apps/server/src/platform/routes/` (mounted by `apps/server/src/api/platform.ts`) |
| Web UI: `/users` (members, teams, roles, service accounts, API keys), `/settings` (general, authentication, audit, access review), `/audit`, sign-in and Profile → Security | `apps/web/src/pages/{users,settings,audit,auth}/` |
| Tests | `apps/server/test/platform.test.ts` (HTTP, including a fake identity provider and recorded Okta and Entra SCIM traffic) and `test/platform-unit.test.ts` (JWT, TOTP, QR, SCIM filters, permission math) |
| Demo data | `apps/server/scripts/demo-platform.ts` (part of `pnpm demo`) and `scripts/dev-platform.ts` |

## Try it

```sh
PORT=4033 pnpm --filter @opsvorn/server exec tsx scripts/dev-platform.ts
```

This starts an in-memory Opsvorn on <http://localhost:4033> with a small Acme team and the platform
demo data:

- **Acme SSO**, a local OpenID Connect provider with a person picker, wired up as an identity
  provider. Click **Continue with Acme SSO** on the sign-in page and pick anyone. Gladys has no
  account yet and is created on the spot. Hedy uses a contractor domain and is turned away.
- A SCIM token with two weeks of provisioning traffic, teams with owned resources, custom roles,
  service accounts with scoped keys, a personal key, a team key that expires soon, two audit
  streams (one is a local receiver), and two weeks of audit history.
- Mary Jackson signs in with a password and TOTP. The banner prints her email, password and first
  recovery code. Her authenticator secret is `MARY_TOTP_SECRET` in `demo-platform.ts`.

Sign in as `dev@example.com` / `opsvorn-dev-pass` (owner). Use `localhost`, not `127.0.0.1`: the
sign-in callback has to land on the same host that started it.

## Roles and permissions

Every member has one built-in role or one custom role.

| Built-in role | Can |
| --- | --- |
| Viewer | See everything that isn't sensitive (monitors, alerts, incidents, on-call, telemetry, logs, security signals, the member directory), edit their own notification settings and create personal API keys |
| Responder | Viewer, plus acknowledge and resolve alerts, declare and run incidents, edit monitors and dashboards |
| Admin | Everything except managing owners: on-call, integrations, telemetry configuration, people, teams, roles, security, settings and the audit trail |
| Owner | Full access, including other owners. Only owners can be break-glass accounts |

The permission catalog (`PERMISSIONS` in `shared/platform.ts`) groups 34 permissions under
Workspace, Monitoring, Alerts & incidents, On-call, Telemetry, Security, Integrations and
Administration. Each permission names the lowest built-in role that has it (`minRole`), and the
built-in roles are defined by that, so they never drift from the catalog. Permissions marked
*sensitive* (for example `logs.read.sensitive`, `users.write`, `roles.write`, `sso.write`,
`audit.read`) are highlighted in the role editor.

### Custom roles

**Users → Roles → New role** lets you pick permissions. A custom role gets a *derived rank*: the
highest built-in role whose permissions it fully contains. Routes that still check a built-in role
(most of Opsvorn) see that rank, raised to what the role's permissions imply for the area being
called. For example, a role with only `alerts.read` and `alerts.ack` can acknowledge alerts but
can't edit a monitor, even though both routes check for "responder".

Rules that keep this safe:

- You can only create, edit, delete or assign a role whose permissions you hold yourself.
- Changing a role's permissions takes effect on the next request of everyone who has it.
- Deleting a role moves its members to the role's derived built-in role.

### How a request is checked

1. The session cookie (with CSRF origin checks), or `Authorization: Bearer vgl_…` for API keys.
2. A member's permissions are their role's. An API key gets its owner's permissions, limited to
   the key's role and, when set, to its scopes.
3. `API_AREAS` maps each API path prefix to a read permission and a write permission. GET, HEAD
   and read-only POSTs (`/query`, `/search`, `/export` and similar) need the read permission;
   everything else needs the write permission. The most specific prefix wins.
4. Routes add their own checks on top (`requireRole`, `requirePermission`, ownership checks).

Scoped API keys are refused on paths that are missing from `API_AREAS`, so a new area is closed to
them until it's mapped. Custom roles fall back to their derived rank there.

### For other teams: protecting a new area

- Add your path prefixes to `API_AREAS` in `apps/server/src/shared/platform.ts`, with the
  permissions that read and change it. Reuse an existing permission where one fits (for example
  `telemetry.read` / `telemetry.write`). Add a new one to `PERMISSIONS` only if admins need to
  grant it separately.
- On routes, use `requirePermission(ctx, 'monitors.write')` as the pre-handler, the same way as
  `requireRole(ctx, 'responder')`. It accepts several permissions (any of them passes). Inside a
  handler, use `userCan(req.user, 'logs.read.sensitive')` for conditional behavior and
  `assertPermission(req.user, '…')` to fail with a 403 that names the permission.
- `requireRole` keeps working for built-in roles, custom roles and scoped keys, thanks to the area
  check above.

### Inviting people

**Team → Members → Invite member** adds someone and emails them a link to choose their own password.
The link works once and lasts 7 days; **Resend invitation** in the member's menu sends a new one.
With single sign-on enforced, the email points to the sign-in page instead. If the workspace can't
send email yet, you get the link to share yourself. You can also set a password for them, which
sends nothing.

People who forget their password choose **Forgot password?** on the sign-in page and get a link that
lasts an hour. An admin can also send one with **Send password link** (24 hours). Choosing a new
password signs that person out everywhere, and two-factor authentication still applies.

## Teams

**Users → Teams** lists teams with their members, owned resources and on-call. A team has a name,
a handle (lowercase letters, digits and dashes, up to 48 characters, used in tags and filters), a
color and a description.

- **Members** are team **admins** or **members**. Team admins can rename the team, manage its
  members and resources, and create and revoke the team's API keys, without being workspace admins.
  Anyone with `teams.write` can manage every team.
- **Ownership.** A team owns services, monitors, dashboards, schedules, escalation policies, SLOs
  and status pages. You assign them on the team page (`POST /teams/:id/resources`), and each
  resource has at most one owner. Monitors and dashboards tagged `team:<handle>` belong to that
  team too, unless they are assigned to another team explicitly.
- **Showing owners elsewhere.** Any member can look up owners with
  `GET /api/v1/teams/by-entity?type=monitor&ids=<id>,<id>` (returns
  `{ [entityId]: { id, handle, name, color } }`). On the server, use `teamsByEntity()` and
  `teamOwnsEntity()` from `platform/teams.ts`. To link to people pages, use
  `/users?tab=teams&team=<team id>` for a team, `/users?member=<user id>` for a member and
  `/users?tab=service-accounts&account=<user id>` for a service account.
- **Team API keys.** A key created for a team can change existing services, monitors,
  dashboards, schedules, escalation policies, SLOs and status pages only when the team owns them,
  and can't make bulk changes. Everything else follows the key's permissions.
- **From the identity provider.** SSO group mappings and SCIM groups add people to teams at every
  sign-in or SCIM push, and remove them when the group goes away. Memberships added by hand are
  left alone.

## API keys and service accounts

**Users → API keys** (and **Profile → API keys** for your own) shows every key you may manage,
with its prefix (`vgl_xxxxxxxx`), owner, role or scopes, team, expiry, IP allowlist, last use and
last IP. The secret is shown once, when it's created or rotated.

| Option | Effect |
| --- | --- |
| Role | The key acts as this built-in role, capped at the owner's role |
| Scopes | Optional permission subset instead of a role's permissions. Capped at what the creator may grant |
| Team | Limits changes to the team's resources (see above) |
| Expiry | `expiresInDays` (1–730) or `expiresAt`. Expired keys fail with a message that says so |
| IP allowlist | Up to 50 addresses or CIDR ranges, IPv4 or IPv6. Other addresses get a 403 |
| Rotate | Issues a new secret. The old one keeps working for a grace period (0–10,080 minutes, default 60), so deployments can roll |

**Service accounts** (**Users → Service accounts**) are non-human members: they can't sign in,
are left out of member pickers (schedules, escalation policies) and are never exposed to SCIM. They have a built-in role (up
to admin) or a custom role, optional team memberships, and their own API keys. Deactivating one
stops all its keys at once. Managing them needs `service_accounts.write`.

People with `api_keys.manage` can see and revoke everyone's keys. Team admins can manage their
team's keys.

## Single sign-on (OpenID Connect)

Under **Settings → Authentication → Single sign-on**, click **Add provider** and pick a preset.
Presets fill in the right scopes and claims and show provider-specific setup steps.

1. In your identity provider, create a **web application** (OIDC, authorization code flow).
   - **Redirect URI:** `https://<your Opsvorn>/sso/oidc/callback` (shown on the provider form; it is
     `OPSVORN_BASE_URL` + `/sso/oidc/callback`, so set `OPSVORN_BASE_URL` to the public URL).
   - **Sign-in URL** (optional, for IdP-initiated tiles): shown on the form as
     `https://<your Opsvorn>/api/v1/auth/sso/<provider id>/start`.
2. Copy the **issuer URL**, **client ID** and **client secret** into Opsvorn. Leave the secret empty
   for a public client: Opsvorn always uses PKCE.
3. Click **Check** next to the issuer (or **Check connection** on a saved provider). Opsvorn fetches
   the discovery document and the signing keys and reports what it found.
4. Click **Try signing in** to complete a real sign-in in this browser. It signs you in as the person
   you authenticate as, so use your own identity provider account.

| Setting | Default | Notes |
| --- | --- | --- |
| Scopes | `openid email profile` | Add `groups` (Okta, Keycloak) to receive group claims |
| Email, name and groups claims | `email`, `name`, `groups` | The groups claim can be a list or a comma-separated string. Entra ID sends group object IDs unless you configure it to send names. If the email claim is missing, `preferred_username` and `upn` are tried |
| Allowed email domains | any | Only these domains may sign in with this provider. The organization-wide list also applies to people created at first sign-in |
| Just-in-time provisioning | on | Creates a member on first sign-in with the default role. When off, only existing members can sign in |
| Default role | responder | Viewer, responder or admin |
| Group mappings | none | Up to 200 rules mapping a group to a team, a role or both. The highest mapped role wins |
| Sync roles | off | Re-applies the mapped role at every sign-in. Owners and custom-role members are never changed |

Sign-in uses the authorization code flow with PKCE (S256), `state` and `nonce`, both kept in a
signed, HTTP-only cookie for 10 minutes. The ID token signature is verified against the provider's
JWKS (RS256, RS384, RS512, PS256, ES256 and ES384), with issuer, audience, expiry and nonce checks
and a small allowance for clock skew. Discovery documents and keys are cached for an hour, and an
unknown key ID triggers a refresh (at most every 5 minutes) so key rotation just works. People are
matched by the provider's subject (`sub`) first and then by email. A token that marks the email as
unverified is refused. Every sign-in records the
provider on the session and in the audit trail, and failures are shown on the provider card.

### Enforcing single sign-on

**Settings → Authentication → Sign-in policy → Require single sign-on** turns off password sign-in for
everyone except the **break-glass owners** you pick. Break-glass owners must have a password and
can still sign in with it if the identity provider is down. The setting needs at least one enabled
provider and one break-glass owner.

## SCIM 2.0 provisioning

SCIM lets the identity provider create, update and deactivate members and manage teams in Opsvorn.

1. **Settings → Authentication → SCIM provisioning → New token.** Copy the token (`vgs_…`). It is
   shown once.
2. In the identity provider's provisioning settings, use:
   - **Base URL / Tenant URL:** `https://<your Opsvorn>/scim/v2`
   - **Authentication:** HTTP header, bearer token, with the token from step 1.
   - **Unique identifier:** `userName` (an email address).
3. Choose the **default role** for provisioned members and what a SCIM `DELETE` does: deactivate
   (default; keeps their history, signs them out and stops their API keys) or delete. Okta and
   Entra ID usually deprovision with `active: false`, which always deactivates.

| Resource | Supported |
| --- | --- |
| `/Users` | List with `filter` (`eq`, `ne`, `co`, `sw`, `ew`, `pr`, `gt`/`ge`/`lt`/`le`, `and`/`or`/`not`, value paths such as `emails[type eq "work"].value`), `startIndex` / `count` (up to 1,000), `sortBy`, `attributes` / `excludedAttributes`; get, create, replace (`PUT`), patch (`PatchOp` add, replace and remove, with or without paths) and delete. `POST /Users/.search` |
| `/Groups` | The same operations. A group is an Opsvorn team; `members` are its members. Groups created by SCIM get a handle from their display name |
| Discovery | `/ServiceProviderConfig`, `/ResourceTypes`, `/Schemas` |

Mapping: `userName` (an email address) becomes the email, `name` / `displayName` the name,
`active` deactivates or reactivates the member, `timezone` is applied when valid and `externalId`
is stored for matching. A `roles` value of `viewer`, `responder` or `admin` sets the role, except
for owners and members with a custom role. The enterprise extension
(`urn:ietf:params:scim:schemas:extension:enterprise:2.0:User`) is accepted. SCIM can't deactivate
or delete the last active owner. Service accounts are not exposed. Every SCIM change is audited with `via = scim` and the token
name.

## Two-factor authentication and sessions

**Profile → Security** shows a member's 2FA status, recovery codes and signed-in devices.

- **Enroll:** scan the QR code (or type the secret) into any authenticator app (RFC 6238: SHA-1, 6
  digits, 30 seconds), then confirm a code. Opsvorn shows **10 recovery codes** once. Each works one
  time, and you can generate a new set at any time.
- **Sign-in:** after the password, Opsvorn asks for a code or a recovery code. A code is accepted
  once (replays fail), with one step of clock drift either side. The challenge lasts 5 minutes.
- **Require two-factor authentication** (**Settings → Authentication → Sign-in policy**): members
  without 2FA must enroll during their next password sign-in before they get a session. Admins see
  who has 2FA under **Users** and in the access review, and can reset a member's 2FA if they lose
  their device.
- **Sessions:** each sign-in creates a session that records the method (password, password + 2FA
  or SSO provider), device, IP address and last activity. Members can sign out other devices.
  Admins can sign out a member everywhere, or everyone at once (**Sign-in policy → Sign out
  everyone**).
- **Session policy:** an idle timeout (0 = never, up to 30 days) and a maximum lifetime (1 hour to
  1 year, default 30 days) apply to every session, including existing ones.
- **Allowed email domains** (organization-wide) restrict which addresses can be invited,
  provisioned by SCIM or created at their first SSO sign-in.

Deactivating a member signs them out everywhere and stops their API keys. Changing a password
signs out their other sessions.

## Audit trail

Every change made by a person, an API key, SCIM or Opsvorn itself is recorded with:

- the **actor** (member or service account; empty for system actions) and **via** (`session`,
  `api_key`, `scim` or `system`);
- the **action** (`create`, `update`, `delete`, `login`, `login_failed`, `rotate`, `deactivate`
  …), the **target** type, ID and name at the time;
- the **IP address** and **user agent**;
- **metadata**, usually a `changes` object of `[before, after]` pairs. Secrets are recorded as
  changed, never by value.

### Explorer

`/audit` searches by text, actor, action, target type, target and channel (via) over a time range,
with counts for each filter value. Click an event for a readable summary, the before/after diff,
the request context and links to the actor and target. Filters live in the URL (`q`, `actor`,
`action`, `entity`, `entityId`, `via` and `range` = `1h`, `24h`, `7d`, `30d`, `90d` or `all`), so a
search can be shared and other pages can link to it, for example
`/audit?entity=monitor&entityId=<id>`.

### Export

**Export** downloads the current search as CSV or JSON (up to 50,000 events). CSV columns are `id,
time, actor, actor_email, via, ip, action, entity_type, entity_id, user_agent, meta`. Cells that a
spreadsheet would run as a formula are neutralized.

### Streaming

**Settings → Audit log → Streaming → New stream** sends events to a SIEM as they happen, in ID order, in batches
of up to 200. A failing destination is retried with exponential backoff (up to every 10 minutes)
from where it left off, and the error shows on its card. Each destination can be limited to some
actions and target types, start from now or from the beginning, be paused, and be re-sent from
the beginning.

Every event has this shape:

```json
{
  "id": 4211,
  "time": "2026-12-12T14:03:09.112Z",
  "action": "update",
  "entityType": "monitor",
  "entityId": "6d0f…",
  "actor": { "id": "a1c2…", "name": "Grace Hopper", "email": "grace@acme.example" },
  "via": "session",
  "ip": "203.0.113.24",
  "userAgent": "Mozilla/5.0 …",
  "meta": { "name": "Checkout API", "changes": { "interval": [60, 30] } }
}
```

**Webhook** destinations receive `POST {"source":"opsvorn","type":"audit","events":[…]}` with
`User-Agent: Opsvorn-Audit-Stream/1`. When a signing secret is set, the `x-opsvorn-signature` header is
`t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. Verify it like this:

```js
import crypto from 'node:crypto';

function verify(header, rawBody, secret, toleranceS = 300) {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) < toleranceS;
  return fresh && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1 ?? ''));
}
```

Requests time out after 10 seconds. Redirects and non-2xx responses count as failures.

**Syslog** destinations receive RFC 5424 messages (facility *log audit*, severity *notice*, so PRI
`<109>`), with app name `opsvorn`, the action as the message ID and the JSON event as the message.
UDP sends one datagram per event. TCP and TLS use octet counting (RFC 6587).

### Retention

**Settings → Audit log → Retention** keeps events for 7 to 365 days (default 365). Older events are
deleted hourly. Export or stream events you must keep longer.

## Access review

**Settings → Access review** is a one-page report for periodic access reviews:

- **Seats:** people by role (custom roles grouped) and by source (local, SSO, SCIM), service
  accounts, deactivated members and who was active in the last 30 days.
- **Adoption:** members with 2FA and members linked to an identity provider.
- **API keys:** scoped, team and service account keys, keys expiring in the next 14 days, expired
  keys, keys unused for 30 days and keys with an IP allowlist.
- **Sessions:** active sessions, how many came from SSO or used 2FA (an SSO sign-in can count as
  both), how many had neither, and how many people they belong to.
- **Teams:** total, managed by SCIM and empty.
- **Audit activity:** events per day for the last 30 days.
- **Ingest and storage:** telemetry ingested per signal over 30 days, and database storage per
  product.

`GET /api/v1/access-review` returns the same data.

## API reference

All endpoints below are under `/api/v1` and take and return JSON, unless the path starts with
`/scim/v2` or `/sso`. Examples assume:

```sh
OPSVORN=https://opsvorn.example.com
AUTH="Authorization: Bearer $OPSVORN_TOKEN"   # an API key (vgl_…)
```

### Roles and permissions

| Method and path | Permission | Notes |
| --- | --- | --- |
| `GET /permissions` | `users.read` | The catalog, with groups, labels and which permissions the caller holds |
| `GET /roles` | `users.read` | Built-in and custom roles with member counts |
| `POST /roles`, `PATCH /roles/:id`, `DELETE /roles/:id` | `roles.write` | `{ name, description?, permissions: [...] }` |

```sh
curl -s -X POST "$OPSVORN/api/v1/roles" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"Support engineer","permissions":["workspace.read","alerts.read","alerts.ack","incidents.read","logs.read"]}'
```

Assign a custom role with `PATCH /users/:id` and `{ "customRoleId": "<id>" }`. Assign a built-in
role with `{ "role": "responder", "customRoleId": null }`.

### Members

| Method and path | Permission |
| --- | --- |
| `GET /users/directory` | `users.read` |
| `POST /users` (add; `"invite": true` emails a link to choose a password), `PATCH /users/:id` | `users.write` |
| `POST /users/:id/password-link` (email a link again; it is also in the answer) | `users.write` |
| `POST /users/:id/deactivate`, `POST /users/:id/reactivate` | `users.write` |
| `GET /users/:id/sessions`, `DELETE /users/:id/sessions` | `users.write` |
| `DELETE /users/:id/mfa` (reset 2FA) | `users.write` |

### Teams

| Method and path | Who |
| --- | --- |
| `GET /teams`, `GET /teams/:id` | `users.read` |
| `GET /teams/by-entity?type=&ids=` | Any member |
| `POST /teams`, `DELETE /teams/:id` | `teams.write` |
| `PATCH /teams/:id` | `teams.write` or a team admin |
| `PUT /teams/:id/members/:userId` (`{ role: "admin" \| "member" }`), `DELETE /teams/:id/members/:userId` | `teams.write` or a team admin |
| `POST /teams/:id/resources` (`{ type, id }`), `DELETE /teams/:id/resources/:type/:entityId` | `teams.write` or a team admin |
| `GET /teams/:id/assignable?type=&q=` | `users.read`. Resources of a type that can be assigned, with their current owner |

```sh
curl -s -X POST "$OPSVORN/api/v1/teams" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"Payments","handle":"payments","color":"emerald","members":[{"userId":"<id>","role":"admin"}]}'
curl -s -X POST "$OPSVORN/api/v1/teams/<team id>/resources" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"type":"service","id":"<service id>"}'
```

### API keys and service accounts

| Method and path | Who |
| --- | --- |
| `GET /api-keys` (`?userId=`, `?teamId=`) | Your keys; all keys with `api_keys.manage`; service account keys with `service_accounts.write`; team keys for team admins |
| `POST /api-keys` | `{ name, role?, scopes?, teamId?, userId? (service account), expiresInDays? \| expiresAt?, ipAllowlist? }`. Returns `{ apiKey, token }` |
| `PATCH /api-keys/:id` | `name`, `role`, `scopes`, `expiresAt`, `ipAllowlist` |
| `POST /api-keys/:id/rotate` | `{ graceMinutes? }`. Returns `{ apiKey, token }` |
| `DELETE /api-keys/:id` | Revokes the key |
| `GET /service-accounts` | `users.read` |
| `POST /service-accounts`, `PATCH /service-accounts/:id`, `DELETE /service-accounts/:id`, `POST /service-accounts/:id/deactivate` / `reactivate` | `service_accounts.write`. Body: `{ name, description?, role?, customRoleId?, teamIds? }` |

```sh
# A service account for CI with a key that can only manage monitors, from the CI network, for 90 days
SA=$(curl -s -X POST "$OPSVORN/api/v1/service-accounts" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"GitHub Actions","role":"responder"}' | jq -r .id)
curl -s -X POST "$OPSVORN/api/v1/api-keys" -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"name\":\"deploy\",\"userId\":\"$SA\",\"role\":\"responder\",\"scopes\":[\"monitors.read\",\"monitors.write\"],\"expiresInDays\":90,\"ipAllowlist\":[\"10.20.0.0/16\"]}"

# Rotate with a 2-hour overlap
curl -s -X POST "$OPSVORN/api/v1/api-keys/<key id>/rotate" -H "$AUTH" -H 'content-type: application/json' -d '{"graceMinutes":120}'
```

### Authentication settings

All need `settings.read` to read and `sso.write` to change.

| Method and path | Notes |
| --- | --- |
| `GET /security-policy`, `PUT /security-policy` | `{ requireMfa, enforceSso, breakGlassUserIds, sessionIdleMinutes, sessionMaxHours, allowedEmailDomains }`, any subset |
| `POST /security-policy/revoke-sessions` | Signs everyone out except the caller. Returns `{ revoked }` |
| `GET /sso/providers`, `POST /sso/providers`, `PATCH /sso/providers/:id`, `DELETE /sso/providers/:id` | See the provider settings above. `clientSecret`: omit to keep, `null` to remove |
| `POST /sso/test` (`{ issuer }`), `POST /sso/providers/:id/test` | Discovery and key check. Returns `{ ok, … }` or `{ ok: false, error }` |
| `GET /sso/providers/:id/identities` | People linked to the provider |
| `GET /scim/tokens`, `POST /scim/tokens` (`{ name }`), `DELETE /scim/tokens/:id` | The token is returned once |
| `GET /scim/settings`, `PUT /scim/settings` | `{ defaultRole, deprovision: "deactivate" \| "delete" }` |

```sh
curl -s -X POST "$OPSVORN/api/v1/sso/providers" -H "$AUTH" -H 'content-type: application/json' -d '{
  "name": "Okta", "preset": "okta",
  "issuer": "https://acme.okta.com", "clientId": "0oa…", "clientSecret": "…",
  "scopes": "openid email profile groups",
  "allowedDomains": ["acme.example"],
  "groupMappings": [{ "group": "opsvorn-admins", "role": "admin" }, { "group": "payments-eng", "teamId": "<team id>" }]
}'
curl -s -X PUT "$OPSVORN/api/v1/security-policy" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"requireMfa":true,"sessionIdleMinutes":480,"sessionMaxHours":168}'
```

### Sign-in, 2FA and sessions

These are used by the web app with the session cookie.

| Method and path | Notes |
| --- | --- |
| `GET /auth/status` | Whether setup is needed, the signed-in user, enabled SSO providers, whether password sign-in is allowed |
| `POST /auth/login` | `{ email, password }`. Returns `{ user }`, `{ mfaRequired, challenge }` or `{ mfaEnrollmentRequired, challenge }` |
| `POST /auth/login/mfa` | `{ challenge, code }` or `{ challenge, recoveryCode }` |
| `POST /auth/login/mfa/enroll`, `POST /auth/login/mfa/activate` | Enrollment during sign-in when 2FA is required |
| `POST /auth/password/forgot` | `{ email }`. Emails a link to choose a new password. The answer is the same for unknown addresses |
| `POST /auth/password/reset` | `{ token, password }`, with the token from the link. Signs the person out everywhere |
| `GET /auth/sso/:id/start?returnTo=/path` | Redirects to the identity provider. `login_hint` is passed through |
| `GET /sso/oidc/callback` | The redirect URI (outside `/api/v1`) |
| `GET /auth/mfa`, `POST /auth/mfa/enroll`, `POST /auth/mfa/activate`, `POST /auth/mfa/recovery-codes`, `DELETE /auth/mfa` | Your own 2FA. Disabling needs a current code and is refused when 2FA is required |
| `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `DELETE /auth/sessions` | Your sessions. `DELETE /auth/sessions` signs out every other device |

### Audit

| Method and path | Permission | Notes |
| --- | --- | --- |
| `GET /audit` | `audit.read` | Filters: `actor` (member ID or `system`), `action`, `entityType`, `via` (comma-separated, up to 50 each), `entityId`, `q`, `from`, `to` (ISO or epoch ms), `before` (cursor), `limit` (1–500, default 100). Returns `{ entries, nextCursor }` |
| `GET /audit/facets` | `audit.read` | Counts per action, target type, actor and via for the same filters |
| `GET /audit/export?format=csv\|json` | `audit.read` | Same filters, `limit` up to 50,000 |
| `GET /audit/streams`, `POST /audit/streams`, `PATCH /audit/streams/:id`, `DELETE /audit/streams/:id`, `POST /audit/streams/:id/test` | `audit.manage` | See below |
| `GET /audit/settings`, `PUT /audit/settings` | `audit.manage` | `{ retentionDays }` (7–365) |

```sh
# Everything Grace changed last week, as CSV
curl -s -H "$AUTH" "$OPSVORN/api/v1/audit/export?format=csv&actor=<grace id>&from=2026-12-01&to=2026-12-08" -o audit.csv

# Stream security-relevant events to a SIEM webhook
curl -s -X POST "$OPSVORN/api/v1/audit/streams" -H "$AUTH" -H 'content-type: application/json' -d '{
  "kind": "webhook", "name": "SIEM",
  "config": { "url": "https://siem.acme.example/ingest/opsvorn", "secret": "…" },
  "filter": { "actions": [], "entityTypes": ["user", "api_key", "sso_provider", "security_policy", "custom_role"] },
  "startFrom": "beginning"
}'

# Or to a syslog collector
curl -s -X POST "$OPSVORN/api/v1/audit/streams" -H "$AUTH" -H 'content-type: application/json' \
  -d '{"kind":"syslog","name":"Splunk","config":{"host":"syslog.acme.example","port":6514,"protocol":"tls"}}'
```

`PATCH /audit/streams/:id` accepts `name`, `enabled`, `config`, `filter` and `resetCursor`
(`"now"` or `"beginning"`). `POST /audit/streams/:id/test` sends one test event and reports the
result.

### SCIM

```sh
SCIM_TOKEN=vgs_…
curl -s -H "Authorization: Bearer $SCIM_TOKEN" "$OPSVORN/scim/v2/Users?filter=userName%20eq%20%22grace@acme.example%22"
curl -s -X PATCH -H "Authorization: Bearer $SCIM_TOKEN" -H 'content-type: application/scim+json' \
  "$OPSVORN/scim/v2/Users/<id>" \
  -d '{"schemas":["urn:ietf:params:scim:api:messages:2.0:PatchOp"],"Operations":[{"op":"replace","path":"active","value":false}]}'
```

## Limits

| Limit | Value |
| --- | --- |
| Custom role permissions | All 34 |
| Group mappings per provider | 200 |
| Allowed email domains | 50 per provider and 50 organization-wide |
| Break-glass owners | 20 |
| API key lifetime | 730 days |
| IP allowlist entries per key | 50 |
| Rotation grace period | 7 days |
| Audit page size | 500 events |
| Audit export | 50,000 events |
| Audit retention | 7–365 days |
| Audit stream filters | 100 actions and 100 target types |
| SCIM page size | 1,000 |
| Session idle timeout | 30 days |
| Session lifetime | 1 year |

## Not yet

- **SAML 2.0.** OpenID Connect covers every major identity provider. SAML needs XML signature
  verification with exclusive canonicalization, which is easy to get subtly wrong; it's planned as
  a separate, carefully reviewed change.
- **Passkeys (WebAuthn).** TOTP is the only second factor today, and it applies to password
  sign-in. People who sign in through SSO use the identity provider's MFA.
- Per-team ingest quotas and usage. Usage reporting belongs to the metering area (`/usage`).
- Audit webhooks can target any URL an admin enters, including private addresses. Treat
  `audit.manage` as a trusted permission.
- `monitors.scripts` (saving browser checks and bots that run code) is only enforced by routes that
  check it.
