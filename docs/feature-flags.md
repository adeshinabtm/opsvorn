# Feature flags

Opsvorn's feature flags decide which code path a user gets without a deploy, and they know how
production is doing while they do it. A flag has **variations** (on/off, strings, numbers or JSON)
and a **targeting** configuration per **environment**: individual users, rules on any context
attribute, reusable **segments** and sticky percentage splits. Applications evaluate flags with
the built-in JavaScript SDK, any **OpenFeature** SDK through the OFREP provider, or plain HTTP.

What sets them apart is the rest of Opsvorn. A **progressive rollout** raises a percentage step by
step and is **guarded** by monitors, SLOs and the error rate of the new variation: when one of them
goes bad, Opsvorn pauses or rolls back the rollout, tells the owner and can page the service's
on-call. SDKs report **exposures**, so every flag shows who got what; spans tagged with the
variant they served give the **impact** of each variation on errors and latency, and
**experiments** turn the same data into significance tests. **Approvals** and **schedules** keep
production changes reviewed, and **hygiene** finds stale flags and the code that still uses them.

| Piece | Where |
| --- | --- |
| Model, validation, the evaluator, hashing, API types (shared with the web UI and the SDK as `@shared/flags`) | `apps/server/src/shared/flags.ts` |
| Environments and the config snapshots SDKs read | `apps/server/src/flags/store.ts`, `flags/environments.ts` |
| Flag CRUD, change requests (approvals and schedules), audit | `flags/changes.ts` |
| Progressive rollouts and guards | `flags/rollouts.ts` |
| Segments, SDK keys, streams | `flags/segments.ts`, `flags/keys.ts`, `flags/stream.ts` |
| Exposures, track events, impact, usage | `flags/usage.ts` |
| Experiments and their statistics | `flags/experiments.ts`, `flags/stats.ts` |
| Stale flags and code references | `flags/hygiene.ts` |
| List and detail views | `flags/views.ts` |
| Background loops | `flags/runtime.ts` |
| JavaScript SDK (browser and Node, no dependencies) | `flags/sdk/opsvorn-flags.js`, served at `/flags/v1/sdk.js` and `/flags/v1/sdk.mjs` |
| Management API (`/api/v1/flags/*`) and SDK endpoints (`/ofrep/v1/*`, `/flags/v1/*`) | `apps/server/src/api/flags.ts` |
| Tables | `apps/server/src/db/schema.ts` (`feature_flags`, `flag_*`) |
| Web UI (`/feature-flags/*`) | `apps/web/src/pages/feature-flags/` |
| Tests | `apps/server/test/flags*.test.ts` |
| Demo data and dev server | `apps/server/scripts/demo-flags.ts`, `scripts/dev-flags.ts` |

## Concepts

### Flags and variations

A flag has a **key** (letters, digits, `.`, `_` and `-`, at most 100 characters, used by code), a
name, a description, tags, an owner and optionally the **service** it belongs to. Its **type** is
`boolean`, `string`, `number` or `json`, and every variation's value must have that type. Boolean
flags get `on` and `off` variations; the others list up to 20. The **default on** and **default off**
variations seed each new environment: what the default rule serves and what an off flag serves.

A **temporary** flag (a release toggle) is expected to be removed once it is fully rolled out;
**permanent** flags (entitlements, kill switches, configuration) never count as stale. Only flags
marked **client-side** are visible to client SDK keys, so a browser never learns about server-only
flags.

Archiving a flag hides it from SDKs (they get `FLAG_NOT_FOUND` and fall back to the default in
code) and from the list, keeping its history. Admins can delete an archived flag for good. A flag
that another flag uses as a prerequisite cannot be archived.

### Environments

Every flag has its own configuration in each environment. Opsvorn starts with **Production**,
**Staging** and **Development**; admins can add up to 20, give them a color, reorder them and mark
them as:

- **Production**: the environment used by default for exposures, hygiene and the flag list's
  "stale" checks.
- **Require approval**: changes there wait for a second person (see below).

A new environment starts with every flag off, or as a copy of another environment's targeting.
Each environment has its own SDK keys and its own revision number, which SDKs use to know when to
refetch.

### Targeting and evaluation

An environment's configuration of a flag has an on/off switch, an **off variation**, individual
**targets**, ordered **rules**, a **default rule** and **prerequisites**. A context (the user,
device or request being evaluated) is a JSON object; `targetingKey` (or `key`) identifies the unit,
and dotted paths reach nested attributes (`user.plan`). Evaluation stops at the first step that
decides:

| Step | Result | Reason |
| --- | --- | --- |
| Unknown or archived flag | The caller's default | `ERROR` with `FLAG_NOT_FOUND` |
| The flag is off | The off variation | `DISABLED` |
| A prerequisite flag is off or does not serve one of the listed variations | The off variation | `PREREQUISITE_FAILED` |
| The targeting key is listed under a variation | That variation | `TARGETING_MATCH` |
| The first rule whose conditions all match | Its variation, or its split | `TARGETING_MATCH` (`SPLIT` for a split) |
| Otherwise, the default rule | Its variation, or its split | `DEFAULT` (`SPLIT` for a split) |

A rule without conditions never matches. Conditions compare an attribute with a list of values
and can be negated:

| Operators | Matches when the attribute |
| --- | --- |
| `in`, `contains`, `starts_with`, `ends_with` | equals one of the values, or contains / starts / ends with one |
| `matches` | matches one of the regular expressions (at most 500 characters each) |
| `lt`, `lte`, `gt`, `gte` | compares as a number |
| `semver_eq`, `semver_lt`, `semver_lte`, `semver_gt`, `semver_gte` | compares as a semantic version (`2.10.0 > 2.9.3`) |
| `before`, `after` | is a date (ISO 8601 or epoch milliseconds) before or after the value |
| `in_segment` | (the targeting key) is in one of the segments |
| `exists` | is set |

A missing attribute never matches, even negated (so "plan is not one of `free`" skips contexts
without a plan); a negated `exists` is how to match it. An array attribute matches when any of its
elements does.

The simulator on a flag's Targeting tab evaluates a context against the saved configuration or
against unsaved edits, and shows every step it took.

### Percentage splits and bucketing

A split serves variations by weight, in thousandths of a percent. A unit's bucket is
`FNV-1a(flagKey.salt.unit)` (32 bits, finished with the MurmurHash3 avalanche) scaled to
0–99,999, so the same user always lands in the same bucket and raising a percentage only adds
users. The unit is the targeting key, or another attribute (`bucketBy`, for example `accountId` so
a whole account moves together). A context without that attribute gets the default with
`TARGETING_KEY_MISSING`. Every flag has its own salt, so users who get one flag early do not get
all of them early.

### Segments

A segment is a reusable audience, shared by every flag and environment: listed keys that are
always in, listed keys that are never in (exclusion wins), and rules (a context is in the segment
when any rule matches, and a rule matches when all its conditions do). Rules refer to segments with
`in_segment`, and segments may refer to other segments. A segment that a flag still uses cannot
be deleted.

### Changes: approvals, schedules and the kill switch

Every change to an environment's configuration is recorded with who made it, a comment and a diff,
and bumps the environment's revision so SDKs pick it up within a second over their stream.

- In an environment that **requires approval**, a change becomes a **pending** request that
  someone else must approve (any responder other than the requester). The requester or an admin
  can cancel it. Approving applies it; if the flag changed in the meantime, the approval fails
  rather than overwrite the newer edit, except for plain on/off toggles.
- A change can be **scheduled** for later (it applies within 10 seconds of the time). A scheduled
  change in an approval environment is applied only once it is approved.
- Turning a flag **off** never waits for approval: it is the kill switch.
- Saving with the version you loaded (`baseVersion`) fails with 409 when someone else changed the
  flag first, instead of overwriting their edit.

### Progressive rollouts and guards

A rollout moves one rule (or the default rule) from a **baseline** variation to a new one in steps,
by default 1% for 30 minutes, 5% for an hour, 25% for 2 hours, 50% for 4 hours, then 100%. Each step
is a normal, audited change. You can pause, resume, advance a step, complete or roll back at any
time; editing the rule by hand cancels the rollout. In an environment that requires approval only
admins can start a rollout, and starting it is the approval.

The flag's **guard** watches the rollout:

- **Monitors**: any of them going down, or alerting since the rollout (re)started.
- **SLOs**: a burn-rate alert on any of them.
- **Error rate**: spans tagged with the flag (see [Impact](#exposures-and-impact)) showing an error
  rate for the new variation more than N percentage points above the baseline over the last 15
  minutes, once both have the minimum number of samples.

When the guard trips, Opsvorn **pauses** (holds the current percentage) or **rolls back** (everyone
gets the baseline), whichever the guard says. It notifies the chosen notification channels and the
flag's owner, records the reason on the rollout and in the audit log, and with **page** set opens an
alert on the flag's service so its escalation policy pages the on-call. A rollout cannot start
while a guard monitor is already down or one of its SLOs is alerting. Guards are checked every 10
seconds, and at once when a monitor goes down or an alert fires.

### Exposures and impact

SDKs report which variation each evaluation served (an **exposure**) in batches, optionally sampled
(`exposureSampleRate`; the counts are scaled back up). Opsvorn keeps per-minute counts per variation
for 30 days and shows them on each flag, along with when the flag was last evaluated in each
environment.

**Impact** compares variations using your traces: tag spans with `feature_flag.<key>` set to the
variant served (the SDK's `OpsvornFlags.spanAttributes(details)` builds that attribute), and the
Monitoring tab charts the error rate and p95 latency of each variation. The same data drives the
error-rate guard.

### Experiments

An experiment tests a flag's variations against a control in one environment. Units are counted
from exposures that carry a targeting key, from the moment each unit first saw a variation. Metrics
are either:

- **Conversion**: the share of units with at least one matching span or event.
- **Mean**: the average of a span field or event value per unit (units without one count as 0 for
  events, for example revenue per user).

Metrics come from **spans** (a search query, plus the span attribute that holds the unit's key)
or from **events** sent with the SDK's `track(name, { context, value })` (kept for 90 days). Results
use a two-sided two-proportion z-test for conversions and Welch's t-test for means, at the
experiment's confidence level (95% by default), with the relative lift and its confidence
interval. A chi-square **sample ratio mismatch** check warns when the observed split differs from
the configured one (p < 0.001, from 20 units), which usually means broken assignment or logging.

An experiment is a draft until it starts; its flag, variations and metrics are fixed once it runs.

### Hygiene and code references

A flag is **stale** when it is temporary and has served one variation to everyone in production for
30 days, when nothing has evaluated it for 7 days, or when it was created 7 days ago and never
evaluated. The Cleanup page lists stale flags with where they are still referenced in code.

Code references come from CI: a small script (shown on the Setup page) runs `git grep` for every
flag key and uploads the matches. Each upload replaces the references for that repository and
branch.

### Roles

| Role | Can |
| --- | --- |
| Viewer | See flags, segments, experiments, changes and the simulator |
| Responder | Create and change flags, segments and experiments, review changes, run rollouts, upload code references |
| Admin | Manage environments and SDK keys, delete archived flags, start rollouts in approval environments, cancel anyone's change |

## Setting up

1. **Environments.** Open **Feature flags → Setup** and check the environments. Turn on **Require
   approval** for production if changes there should be reviewed.
2. **An SDK key.** Create a key for the environment your application runs in:
   - **Server** keys (`vgf_srv_…`) are secret. They download the whole configuration and evaluate
     locally, so checking a flag costs no network call.
   - **Client** keys (`vgf_cli_…`) are safe to ship in a web page. They only see client-side
     flags, ask Opsvorn to evaluate for the current user, and can be limited to origins
     (`https://app.example.com`, `https://*.example.com`). An empty list allows any origin; with a
     list, requests without an `Origin` header are refused.

   The key is shown once. Revoking it takes effect immediately.
3. **The SDK.** Node.js (18+), loaded straight from Opsvorn or vendored into your repository:

   ```js
   // curl -o opsvorn-flags.mjs https://opsvorn.example.com/flags/v1/sdk.mjs
   import OpsvornFlags from './opsvorn-flags.mjs';

   const flags = OpsvornFlags.createClient({ url: 'https://opsvorn.example.com', sdkKey: process.env.OPSVORN_FLAGS_KEY });
   await flags.ready();

   const context = { targetingKey: user.id, plan: user.plan, country: user.country };
   if (flags.getBooleanValue('new-checkout', false, context)) {
     // new code path
   }
   flags.track('checkout_completed', { context, value: order.total });
   process.on('SIGTERM', () => flags.close());
   ```

   In a browser, with a client key:

   ```html
   <script src="https://opsvorn.example.com/flags/v1/sdk.js"></script>
   <script>
     const flags = OpsvornFlags.createClient({
       url: 'https://opsvorn.example.com',
       sdkKey: 'vgf_cli_…',
       context: { targetingKey: currentUser.id, plan: currentUser.plan },
     });
     flags.ready().then(render);
     flags.on('change', render);
     function render() {
       document.getElementById('new-feature').hidden = !flags.getBooleanValue('new-checkout', false);
     }
   </script>
   ```

   The client has `getBooleanValue`, `getStringValue`, `getNumberValue` and `getObjectValue`, the
   matching `*Details` methods (value, variant, reason, error code), `allFlags()`, `setContext()`
   (browsers), `on('change')`, `track()`, `flush()` and `close()`. It never throws from a getter:
   anything wrong returns the default you passed. Options: `stream` (default on), `pollIntervalMs`
   (30 s, at least 5 s), `flushIntervalMs` (10 s), `exposures` and `exposureSampleRate`.
4. **OpenFeature.** The SDK includes a provider for `@openfeature/server-sdk` and
   `@openfeature/web-sdk`:

   ```js
   import { OpenFeature } from '@openfeature/server-sdk';
   await OpenFeature.setProviderAndWait(new OpsvornFlags.OpenFeatureProvider({ url, sdkKey }));
   const enabled = await OpenFeature.getClient().getBooleanValue('new-checkout', false, { targetingKey: user.id });
   ```

   OpenFeature SDKs in other languages can use their OFREP provider with Opsvorn's URL as the base
   URL and `Authorization: Bearer <SDK key>` as a header.
5. **Impact.** Add `feature_flag.<key>` = variant to the spans of requests that evaluated the flag,
   for example `span.setAttributes(OpsvornFlags.spanAttributes(flags.getBooleanDetails(...)))`.
6. **Code references.** Copy the scan script and workflow from **Setup → Code references** into
   your repository and add a `OPSVORN_API_KEY` secret holding an API key with the Responder role.

## API reference

The management API is under `/api/v1` and takes a session or an API key
(`Authorization: Bearer vgl_…`). Writes return the updated object; errors are
`{ "error": "…" }` with 400 (invalid), 403 (role), 404, 409 (conflict, such as a stale
`baseVersion`) or 429.

| Method and path | Role | What it does |
| --- | --- | --- |
| `GET /flags` (`?archived=1`) | viewer | Flags with their state in every environment, counts and stale reasons |
| `POST /flags` | responder | Create a flag: `key`, `name`, `type`, `variations`, `tags`, `temporary`, `clientSide`, `serviceId`, `guard`, … |
| `GET`, `PATCH /flags/:key` | viewer, responder | Detail; change settings, variations and the guard |
| `POST /flags/:key/archive`, `/restore` | responder | Archive or restore |
| `DELETE /flags/:key` | admin | Delete an archived flag |
| `PUT /flags/:key/envs/:env` | responder | Replace an environment's targeting: `config`, `baseVersion`, `comment`, `scheduleAt` |
| `POST /flags/:key/envs/:env/toggle` | responder | Turn on or off: `enabled`, `comment`, `scheduleAt` |
| `POST /flags/:key/evaluate` | viewer | Simulate: `env`, `context` and optionally an unsaved `config`; returns the result and a trace |
| `GET /flags/:key/changes` | viewer | Change history |
| `GET /flags/:key/exposures` | viewer | Exposures per variation: `env`, `from`, `to` (epoch ms, up to 30 days) |
| `GET /flags/:key/impact` | viewer | Requests, error rate and p95 per variation from spans (up to 7 days) |
| `GET /flags/:key/code-refs` | viewer | Code references |
| `GET`, `POST /flags/:key/rollouts` | viewer, responder | Rollouts; start one: `envKey`, `variation`, `ruleId`, `baseline`, `steps`, `bucketBy` |
| `POST /flags/rollouts/:id/pause`, `/resume`, `/advance`, `/complete`, `/rollback` | responder | Control a rollout |
| `GET /flags/rollouts` (`?active=1`) | viewer | Rollouts across flags |
| `GET /flags/changes` (`?status=pending,scheduled&env=&flag=`) | viewer | Change requests across flags |
| `POST /flags/changes/:id/approve`, `/reject`, `/cancel` | responder | Review: `comment` |
| `POST /flags/evaluate` | viewer | Every flag for one context in an environment |
| `GET`, `POST /flags/segments`; `GET`, `PATCH`, `DELETE /flags/segments/:key` | viewer, responder | Segments |
| `GET`, `POST /flags/experiments`; `GET`, `PATCH`, `DELETE /flags/experiments/:id` | viewer, responder | Experiments |
| `POST /flags/experiments/:id/start`, `/stop` | responder | Start, or stop with a `decision` |
| `GET /flags/experiments/:id/results` | viewer | Units, metrics, lifts, p-values and the sample ratio check |
| `GET /flags/hygiene` | viewer | Stale flags with their reasons and code references |
| `POST /flags/code-refs` | responder | Replace a repository's references: `repository`, `branch`, `commit`, `refs[]` |
| `GET`, `POST /flags/environments`; `PATCH`, `DELETE /flags/environments/:key`; `PUT /flags/environments/order` | viewer / admin | Environments |
| `GET`, `POST /flags/sdk-keys`; `PATCH`, `DELETE /flags/sdk-keys/:id`; `POST /flags/sdk-keys/:id/revoke` | admin | SDK keys |

Create a flag and turn it on for 10% of production, plus everyone at Acme:

```bash
curl -X POST "$OPSVORN_URL/api/v1/flags" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"key": "new-checkout", "name": "New checkout", "tags": ["checkout"]}'

curl -X PUT "$OPSVORN_URL/api/v1/flags/new-checkout/envs/production" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' \
  -d '{
    "comment": "Staff and 10% of everyone",
    "config": {
      "enabled": true,
      "offVariation": "off",
      "targets": [],
      "prerequisites": [],
      "rules": [{"name": "Staff", "conditions": [{"attribute": "email", "op": "ends_with", "values": ["@acme.com"]}], "serve": {"variation": "on"}}],
      "fallthrough": {"rollout": {"weights": [{"variation": "on", "weight": 10000}, {"variation": "off", "weight": 90000}]}}
    }
  }'
```

The response's `status` is `applied`, `pending` (waiting for approval), `scheduled` or `unchanged`.

Roll it out to everyone over a day, guarded by the flag's monitors and SLOs:

```bash
curl -X POST "$OPSVORN_URL/api/v1/flags/new-checkout/rollouts" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"envKey": "production", "variation": "on", "steps": [{"percent": 10, "minutes": 60}, {"percent": 50, "minutes": 480}, {"percent": 100, "minutes": 0}]}'
```

Kill it (never waits for approval):

```bash
curl -X POST "$OPSVORN_URL/api/v1/flags/new-checkout/envs/production/toggle" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"enabled": false, "comment": "Checkout errors"}'
```

### SDK endpoints

These are at the root of the server, take an SDK key (`Authorization: Bearer vgf_…`,
`X-API-Key`, or `?key=` for `EventSource` and beacons) and answer CORS requests: client keys from
their allowed origins, server keys never from a browser.

| Method and path | Keys | What it does |
| --- | --- | --- |
| `POST /ofrep/v1/evaluate/flags/:key` | server, client | Evaluate one flag ([OFREP](https://openfeature.dev/specification/appendix-c)): `{ "context": {…} }` |
| `POST /ofrep/v1/evaluate/flags` | server, client | Evaluate every flag the key can see; send `If-None-Match` with the last `ETag` to get 304 when nothing changed |
| `GET /ofrep/v1/configuration` | server, client | OFREP provider capabilities |
| `GET /flags/v1/config` | server | The environment's full configuration for local evaluation (`ETag`, 304) |
| `GET /flags/v1/stream` | server, client | Server-sent events: the new configuration (server keys) or a `change` notice (client keys) on every change |
| `POST /flags/v1/exposures` | server, client | `{ "exposures": [{ "flagKey", "variant", "count", "units" }] }` |
| `POST /flags/v1/track` | server, client | `{ "events": [{ "name", "unit", "value", "ts" }] }` for experiment metrics |
| `GET /flags/v1/sdk.js`, `/flags/v1/sdk.mjs` | none | The JavaScript SDK (script tag or ES module) |

```bash
curl -X POST "$OPSVORN_URL/ofrep/v1/evaluate/flags/new-checkout" \
  -H "Authorization: Bearer $OPSVORN_FLAGS_KEY" -H 'Content-Type: application/json' \
  -d '{"context": {"targetingKey": "user-42", "email": "ada@acme.com"}}'
# {"key":"new-checkout","value":true,"reason":"TARGETING_MATCH","variant":"on","metadata":{"version":4,"ruleId":"…"}}
```

## Limits

| What | Limit |
| --- | --- |
| Environments | 20 |
| Variations per flag | 20 |
| Rules per environment, conditions per rule | 100, 30 |
| Values per condition, individual targets, segment keys | 1,000, 10,000 per variation, 10,000 |
| Prerequisites | 10 per flag, nested at most 10 deep |
| Experiment metrics | 1–10, confidence 80–99.9% |
| Rollout steps | 1–10, each up to 7 days |
| Code references per upload | 20,000 (snippets cut to 500 characters) |
| SDK requests | 1,000 per second per key, bursts of 10,000 |
| Open streams per server | 5,000 (then SDKs poll) |
| Retention | Exposures 30 days, track events 90 days, changes and rollouts kept |
