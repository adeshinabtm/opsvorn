# Workflow Automation

Workflows turn a signal into action. A workflow has one **trigger**: an alert, an incident, a
monitor changing state, a schedule, a signed webhook, or a person clicking Run. Its **steps** act on
Opsvorn (notify, page, acknowledge, declare, mute, query telemetry) and on outside systems (HTTP,
GitHub, Kubernetes, AWS, Slack). Steps can branch, loop, run in parallel, wait, transform data with
a short script, and stop for an **approval** by a person before anything risky happens. A
**runbook** is a workflow that responders run from a form, with the same approvals, audit trail and
history. **Connections** keep the credentials steps use, sealed on the server. Every run is
durable: each step's input, output, logs and timing are stored, so a run survives restarts and can
be re-run from any step.

| Piece | Where |
| --- | --- |
| Model, action catalog, connection kinds, validation, trigger descriptions, limits (shared with the web UI as `@shared/workflows`) | `apps/server/src/shared/workflows.ts` |
| Expression language: `{{ }}` templates, conditions, filters (`@shared/workflow-expr`) | `apps/server/src/shared/workflow-expr.ts` |
| Run engine: step tree walk, retries, timeouts, approvals, leases, cancel and re-run | `apps/server/src/workflows/engine.ts` |
| Trigger inbox, matching, schedules, webhook payloads | `workflows/triggers.ts` |
| Leader loop (wake-ups, takeover, schedules, inbox), retention | `workflows/runtime.ts`, `workflows/state.ts` |
| Actions | `workflows/actions/{opsvorn,telemetry,http,github,kubernetes,aws,slack}.ts` |
| Connections (sealed secrets), outbound HTTP, AWS SigV4 | `workflows/connections.ts`, `workflows/httpclient.ts`, `workflows/sigv4.ts` |
| Script sandbox (`node:vm`) | `workflows/script.ts` |
| Templates | `workflows/templates.ts` |
| API serializers | `workflows/present.ts` |
| HTTP API (`/api/v1/workflows/*`) and the webhook endpoint (`/workflows/hooks/:token`) | `apps/server/src/api/workflows.ts` |
| Tables | `apps/server/src/db/schema.ts` (see [Data model](#data-model)) |
| Web UI (`/workflows/*`), builder, run view | `apps/web/src/pages/workflows/` |
| Tests | `apps/server/test/workflows.test.ts`, `apps/server/test/workflows-unit.test.ts` |
| Dev data | `apps/server/scripts/dev-workflows.ts`, `apps/server/scripts/demo-workflows.ts` |

## Concepts

### Workflows and versions

A workflow is a name, a description, a team, tags, an on/off switch, a runbook flag and a
**definition**:

```json
{
  "trigger": { "type": "alert", "events": ["created"], "severities": ["critical"] },
  "steps": [ … ],
  "settings": { "maxConcurrentRuns": 5, "notifyOnFailure": ["<channel id>"] }
}
```

Saving a changed definition creates a new **version** (with an optional note); changing only the
name, tags or switch does not. Every run records the version it ran, and its page shows that
version's steps even after later edits. Any version can be viewed and restored (restoring saves it
as a new version). Saves carry the version they were based on, so two people editing the same
workflow can't overwrite each other: the second save gets a 409.

Definitions are validated on every save. Problems come back as `issues` with a level (`error` or
`warning`) and the step they belong to. A definition with errors (an unknown action, a missing
required field, a reference to a step that doesn't exist, an expression that doesn't parse) can be
saved, but the workflow is turned off until they are fixed. Warnings (no steps yet, an empty loop
body or error branch) never block.

### Triggers

| Trigger | Fires when | Filters | `trigger.*` in steps |
| --- | --- | --- | --- |
| `manual` | Someone clicks Run, uses a runbook page or calls the API | — | `event: "manual"`, `inputs`, `user { id, name, email }`, plus `alert`/`service`/`monitor` or `incident` when run from one |
| `alert` | An alert is `created` (default), `acknowledged` or `resolved` | `serviceIds`, `severities`, `sources`, `monitorTags` | `event`, `alert { id, summary, details, severity, status, source, dedupKey, url, createdAt, acknowledgedAt, resolvedAt }`, `service { id, name, tier }`, `monitor { id, name, type, tags, url }` |
| `incident` | An incident is `declared` (default), `updated` or `resolved` | `serviceIds`, `severities` (`SEV-1`…`SEV-5`) | `event`, `incident { id, key, number, title, severity, state, status, summary, url, serviceIds, serviceNames, commanderId, commander, tags, declaredAt, resolvedAt }`, and for updates `changes { field: { from, to } }` |
| `monitor` | A monitor goes `down`, `degraded` or `up` | `monitorIds`, `monitorTags`, `serviceIds`, `states` | `event`, `monitor { id, name, type, status, previous, message, tags, url }`, `service` |
| `schedule` | A five-field cron expression matches, in an IANA time zone (default UTC) | — | `event: "schedule"`, `scheduledAt`, `firedAt`, `cron`, `timezone` |
| `webhook` | A request arrives at the workflow's URL (see [Webhooks](#webhooks)) | — | `event: "webhook"`, `body`, `headers`, `query`, `receivedAt` |

Any trigger can also have a `condition`, an [expression](#expressions) on the payload such as
`trigger.alert.summary | contains('5xx')`. Every workflow can also be run by hand, whatever its
trigger, with the `inputs` form described below.

Matching rules:

- **Exactly once.** Alert, incident and monitor events are written to an inbox (the **trigger log**)
  under a key such as `alert:42:created`, then matched. Each match starts one run keyed by the
  event, so a replayed or duplicated event never starts a second run.
- **Fresh events only.** An alert counts as created within 10 minutes of its creation (an
  escalation re-announces an alert; that is not a new alert) and an incident as declared within 2
  minutes of its declaration. `monitor` → `up` fires only when the monitor was down or degraded.
  `incident` → `updated` fires when the title, severity, state, summary, commander or services
  change.
- **Private incidents never trigger workflows.**
- **No loops.** A workflow never triggers itself, and chains of workflows triggering each other stop
  after 3 levels.
- **Rate.** Automatic triggers start at most 60 runs per minute per workflow; the rest are recorded
  in the trigger log as skipped.
- **Schedules** fire from the leader instance. A slot missed while Opsvorn was down fires once when it
  comes back, not once per missed slot.

### Inputs

`trigger.inputs` is a list of form fields shown when the workflow is run by hand and on runbook
pages. Each has a `key`, a `label`, a `type` (`string`, `text`, `number`, `boolean`, `select` with
`options`, `service`, `monitor` or `user`), and optionally `required`, `default` and `help`. Steps
read the values as `inputs.<key>`. Values are checked and converted to the field type before the
run starts; runs started by an automatic trigger get the default values.

### Steps

Every step has an `id` (lowercase letters, digits and `_`, unique in the workflow; later steps read
its result as `steps.<id>.output`) and a `kind`:

| Kind | Does | Output |
| --- | --- | --- |
| `action` | Runs an [action](#actions) with `inputs`, optionally through a `connectionId` | The action's result |
| `if` | Runs `then` or `else` depending on `condition` | `{ value, branch }` |
| `switch` | Runs the case whose `value` equals the `value` expression, else `default` | `{ value, case }` |
| `foreach` | Runs `steps` for every element of `items` (an expression returning a list, or text split on commas and new lines), `concurrency` at a time; the body sees `item` and `index` | `{ count, succeeded, failed, results }`, one result per item with its `index`, `item`, `status`, `error` and the output of the body's last step |
| `parallel` | Runs every branch at the same time and waits for all | `{ branches: [{ name, status }] }` |
| `wait` | Waits `seconds`, or `until` a time | `{ waitedSec, until }` |
| `approval` | Waits for a person (see [Approvals](#approvals)) | `{ approved, decision, decidedBy, comment, timedOut }` |
| `script` | Runs a JavaScript function body over the run's data; `return` gives the output (admins only) | The returned value |
| `stop` | Ends the run as `succeeded`, `failed` or `cancelled` with a message | `{ status, message }` |

Common fields: `name` (shown on the canvas and the run page), `disabled` (the run passes over the
step and its branches), `timeoutSec`, `retry { attempts, backoffSec, factor }` (extra attempts with
a growing delay; `factor` defaults to 2) and `onError`:

- `fail` (default): the run fails.
- `continue`: the error is recorded on the step and the run goes on. Later steps can check
  `steps.<id>.status` and `steps.<id>.error`.
- `branch`: the step's `errorSteps` run (they see `error.message`, `error.stepId` and
  `error.status`), then the run goes on.

Each action has its own default timeout of 5 to 60 seconds (30 for HTTP requests). Scripts default
to 1 second and may take 5 at most.

### Actions

| Group | Actions |
| --- | --- |
| Opsvorn | `opsvorn.notify` (post to notification channels without paging), `opsvorn.page` (open an alert on a service so its escalation policy pages, once per run), `opsvorn.alert.ack`, `opsvorn.alert.resolve`, `opsvorn.alert.escalate`, `opsvorn.alert.note`, `opsvorn.incident.declare`, `opsvorn.incident.note`, `opsvorn.incident.update`, `opsvorn.maintenance` (start a maintenance window), `opsvorn.monitor.mute`, `opsvorn.monitor.check` (check now, optionally waiting for the result), `opsvorn.oncall` (who is on call) |
| Telemetry | `opsvorn.query` (a metrics, logs or spans query reduced to one value), `opsvorn.logs.search`, `opsvorn.changes.recent` (deploys, flag and config changes), `opsvorn.changes.record` |
| HTTP | `http.request` (any method, headers, query, JSON or text body, expected status such as `2xx` or `200,404`) |
| GitHub | `github.issue` (open an issue), `github.dispatch` (start an Actions workflow) |
| Kubernetes | `k8s.restart` (rollout restart of a deployment, statefulset or daemonset), `k8s.scale` |
| AWS | `aws.ec2.reboot`, `aws.lambda.invoke`, `aws.ssm.command` (Run Command) |
| Slack | `slack.message` (incoming webhook or bot token) |
| Utility | `util.set` (name values for later steps), `util.log` |

The builder's step picker lists every action with its fields, defaults and outputs (the catalog is
`ACTIONS` in `shared/workflows.ts`). Actions that can change production (HTTP requests, GitHub
Actions dispatches, Kubernetes and AWS actions) are marked risky: the canvas flags a risky step that
has no approval before it.

Notes and timeline entries written by actions credit the workflow. An alert note reads "Workflow
*Enrich new alerts* added a note" and links to the run.

### Expressions

Text inputs accept `{{ … }}` templates. A value that is exactly one `{{ expr }}` keeps its type (a
number, a list, an object); anything else renders to text. Conditions (`if`, `switch`, `foreach`,
trigger conditions) are bare expressions without braces.

```text
trigger.alert.severity == 'critical' and steps.errors.output.value > 5
steps.logs.output.logs | pluck('message') | slice(0, 3) | join('\n')
trigger.service.name ~ ': ' ~ (inputs.reason ?? 'no reason given')
item.status in [500, 502, 503] ? 'down' : 'up'
```

They read `trigger.*`, `inputs.*`, `steps.<id>.output.*` (and `.status`, `.error`, `.attempt`),
`item` and `index` inside a for-each, `error` inside error steps, `run { id, number, url,
triggerKind, startedBy }`, `workflow { id, name, version }` and `now`. Operators: `== != < <= > >=`,
`and or not` (or `&& || !`), `in`, `+ - * / %`, `~` (joins text), `??` (fallback), `a ? b : c` and
list literals `[a, b]`. Functions are applied with `|` (`x | upper`) or called (`upper(x)`):

| Kind | Functions |
| --- | --- |
| Text | `default(fallback)`, `upper`, `lower`, `trim`, `capitalize`, `truncate(n)`, `replace(from, to)`, `split(sep)`, `join(sep)`, `startsWith`, `endsWith`, `matches(regex)`, `urlencode` |
| Size and membership | `length` (`len`), `count(key?, value?)`, `contains(x)` (or `x in list`) |
| Conversion | `json`, `pretty`, `fromJson`, `number`, `int`, `string`, `bool` |
| Numbers | `round(digits)`, `floor`, `ceil`, `abs`, `percent(digits)`, `min`, `max`, `sum`, `avg` |
| Lists and objects | `first`, `last`, `slice(a, b)`, `reverse`, `sort(key?)`, `unique`, `compact`, `pluck(key)`, `where(key, value?)`, `keys`, `values`, `get(path)` |
| Time | `now()`, `date(v)`, `timestamp(v)`, `ago(v)`, `duration(seconds)` |
| Choice | `if(cond, a, b)` |

The language only reads data: there are no calls into the server, no assignment and no loops, so
an expression is safe to evaluate whoever wrote it. Expressions are limited to 4,000 characters.

### Approvals

An approval step pauses the run until someone decides. It has a `title`, a `message` (a template, so
it can quote the alert, the error count, the change about to happen), `approverIds` (empty means any
responder), `channelIds` (told with a link to the run), `timeoutSec` (1 hour by default, 7 days at
most) and `onTimeout` (`reject` by default, or `approve`).

Listed approvers and admins can decide; when no approvers are listed, any responder can. A comment
is recorded on the run. Approving resumes the run; rejecting, or timing out with `onTimeout:
reject`, ends it as **cancelled**, not failed: nothing went wrong, someone said no. To go on after a
rejection instead, give the approval step `onError: continue` (or an error branch) and check
`steps.<id>.output.approved` later. Waiting approvals are listed on the Approvals tab and on the run
page, where they can be decided.

### Runbooks

Any workflow can be marked as a runbook. Runbooks get their own page (`/workflows/runbooks/:id`)
with the input form, what the steps do in plain words and the recent runs, so responders can run a
procedure without opening the builder. The Run workflow button on alert and incident pages lists
workflows that react to alerts (or incidents) first, then runbooks, then the rest, and passes the
alert or incident to the run as its trigger.

### Connections

A connection keeps the address and credentials of one outside system:

| Kind | Settings | Secrets |
| --- | --- | --- |
| `http` | `baseUrl` (steps can use relative paths), `authType`: `none`, `bearer`, `basic` (`username`) or `header` (`headerName`) | `token`, `password` or `headerValue` |
| `github` | `apiUrl` (GitHub Enterprise Server works too) | `token` (Issues and Actions write) |
| `kubernetes` | `apiUrl`, default `namespace`, `caCert`, `insecureSkipTlsVerify` | `token` (a service account that can get and patch workloads and their scale) |
| `aws` | `region`, `accessKeyId`, `endpoint` (VPC endpoints, LocalStack) | `secretAccessKey`, `sessionToken` |
| `slack` | `mode`: `webhook`, or `bot` with `defaultChannel` and `apiUrl` | `webhookUrl` or `token` |

Secrets are sealed with AES-256-GCM under a key derived from the instance secret and never leave
the server: the API returns only which secret fields are set. Saving a connection without a secret
field keeps the stored value; sending `null` clears it. Only admins create, change, test or delete
connections. A connection that steps still use can't be deleted.

### Runs

A run is `queued`, `running`, `waiting` (a wait, a retry delay or an approval), `succeeded`, `failed`
or `cancelled`. Steps are `running`, `waiting`, `succeeded`, `failed`, `skipped`, `cancelled` or
`rejected`; a failed step whose error was handled (`continue`, `branch`) is marked so.

- **Durable.** The engine walks the step tree from the top on every wake-up; finished steps replay
  from their stored rows and branch and loop decisions are stored too. A run resumes exactly where
  it stopped after a wait, an approval, a retry delay or a restart.
- **One owner at a time.** A run is advanced by one Opsvorn instance holding a 60-second lease,
  renewed every 20 seconds. When an instance dies, the leader hands its runs to another after the
  lease expires.
- **Concurrency.** At most `settings.maxConcurrentRuns` runs of a workflow (5 by default, 50 at most)
  execute at once; the rest wait in the queue.
- **Cancel** stops a queued, running or waiting run. The step in progress is aborted.
- **Re-run** starts a new run with the same trigger payload, on the same version or the latest
  one. Re-running **from a step** copies the results of the steps before it, so a failover that
  failed at step 5 can retry step 5 without repeating steps 1 to 4 (those must have succeeded).
- **Failure notices.** Channels in `settings.notifyOnFailure` are told when a run fails.

### Templates

Five templates start common workflows: restart a deployment on a high error rate (with an
approval), enrich new alerts with logs and recent deploys, declare an incident for critical alerts
on tier-1 services, roll back a feature flag (a runbook), and a daily on-call summary. They fill in
the first enabled channel and an existing connection of the right kind. Templates with an automatic
trigger are created turned off so nothing fires before someone reviewed them.

## Setting up

1. **Add connections** (admins): Workflows → Connections → New connection. Test it before saving.
2. **Create a workflow** from a template, or with New workflow.
3. **Pick the trigger** in the builder (the top card) and its filters.
4. **Add steps** with the + buttons. The step panel shows each field, the data picker inserts
   `{{ }}` references to the trigger, inputs and earlier steps, and problems show on the step and
   next to Save. The JSON button edits the whole definition as text.
5. **Run it by hand** to try it: every trigger can be run manually, and the run page shows each
   step's input, output and logs live.
6. **Turn it on** (the switch on the list or the workflow page).

## Webhooks

A webhook workflow has its own URL, shown on its page:

```text
POST https://opsvorn.example.com/workflows/hooks/<token>
```

- The body can be JSON (by content type, or when it starts with `{` or `[`), a URL-encoded form or
  plain text, up to 1 MB. It reaches steps as `trigger.body`; `trigger.headers` and
  `trigger.query` hold the rest of the request (credentials, cookies and signatures are removed).
- **Signing.** "Add signing secret" on the workflow page (or `POST /api/v1/workflows/:id/webhook`
  with `{ "signing": true }`) creates a new URL and a secret, shown once. From then on requests must
  carry `X-Opsvorn-Signature: sha256=<hex HMAC-SHA256 of the raw body>` (GitHub's
  `X-Hub-Signature-256` is accepted too) or get a 401. The same call without `signing` gives a new
  URL and removes the secret. Without a secret, anyone with the URL can start a run.
- **Retries.** Send an `Idempotency-Key` (or `X-Request-Id`) header: a repeated key returns the
  first run with `"duplicate": true` instead of starting another.
- **Answers.** 202 `{ runId, number, url, duplicate }` when a run started; 200 `{ matched: false,
  reason }` when the trigger condition didn't match or the workflow already started 60 runs in the
  last minute; 400 when a JSON body doesn't parse; 401 for a missing or wrong signature; 404 for an
  unknown URL; 409 when the workflow is off; 429 above 60 requests a minute per URL or 600 per
  client address.

```sh
body='{"service":"checkout","version":"4.2.1","status":"failure"}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | cut -d' ' -f2)
curl -X POST "https://opsvorn.example.com/workflows/hooks/$TOKEN" \
  -H "Content-Type: application/json" \
  -H "X-Opsvorn-Signature: sha256=$sig" \
  -H "Idempotency-Key: deploy-7404780056" \
  -d "$body"
```

## API reference

All endpoints below are under `/api/v1` and take a session or an API key (`Authorization: Bearer
vgl_…`). Reads need the **viewer** role and writes **responder**; connections need **admin**, and so
does saving, copying or restoring a workflow with script steps. Custom roles and scoped API keys need
`workflows.write` to build workflows, `workflows.run` to run them and to cancel or re-run runs, and
`integrations.write` for connections; approvals are open to the step's approvers. Every write is recorded in the audit
log (`workflow.create`, `workflow.update`, `workflow.enable`, `workflow.run`,
`workflow.approval.approve`, …). Runs of a private incident are hidden from people who can't see
the incident.

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/workflows?trigger&enabled&runbook&q` | viewer | List with the last run, 14 days of run counts and 7-day stats |
| POST | `/workflows` | responder | Create `{ name, description?, team?, tags?, enabled?, runbook?, definition? \| triggerType?, note? }` → 201 `{ workflow, issues }` |
| POST | `/workflows/validate` | viewer | `{ definition }` → `{ issues }` |
| GET | `/workflows/options` | viewer | Choices for the builder: channels, services, telemetry service names, monitors, users, schedules, connections |
| GET | `/workflows/templates` | viewer | Templates with their definitions |
| POST | `/workflows/templates/:key` | responder | `{ name? }`: create a workflow from a template → 201 |
| GET | `/workflows/:id` | viewer | Detail with the definition, webhook URL and next scheduled run |
| PUT | `/workflows/:id` | responder | Save `{ name, definition, baseVersion?, note?, … }`: 409 if `baseVersion` is not the current version |
| PATCH | `/workflows/:id` | responder | Change the name, description, team, tags, runbook flag or switch (no new version); turning on fails with 400 while there are errors |
| DELETE | `/workflows/:id` | responder | Delete it and its history; active runs are cancelled → 204 |
| POST | `/workflows/:id/duplicate` | responder | `{ name? }`: copy, turned off → 201 |
| GET | `/workflows/:id/versions` | viewer | Versions, newest first |
| GET | `/workflows/:id/versions/:version` | viewer | One version with its definition |
| POST | `/workflows/:id/versions/:version/restore` | responder | Save that version as the newest |
| POST | `/workflows/:id/run` | responder | `{ inputs?, alertId?, incidentId? }` → 202 run |
| POST | `/workflows/:id/webhook` | responder | `{ signing? }`: new webhook URL (and secret) → `{ url, token, secret }` |
| GET | `/workflows/runs?workflowId&status&trigger&alertId&incidentId&before&limit` | viewer | Runs, newest first. `status` is a comma list; `before` is a run number for paging; `limit` 50 by default, 200 at most |
| GET | `/workflows/runs/:id` | viewer | Run with its trigger payload, definition, steps and approvals |
| POST | `/workflows/runs/:id/cancel` | responder | Cancel |
| POST | `/workflows/runs/:id/rerun` | responder | `{ fromStep?, latest? }` → 202 new run |
| GET | `/workflows/approvals?status&mine&limit` | viewer | `status=pending` (default), `decided` or `all`; `mine=true` for the ones you can decide |
| POST | `/workflows/approvals/:id` | viewer | `{ decision: "approve" \| "reject", comment? }`; only people allowed to decide |
| GET | `/workflows/events?limit` | viewer | Trigger log: events, how many runs each started and why workflows were skipped |
| GET | `/workflows/connections` | viewer | Connections (settings, which secrets are set, usage) |
| POST | `/workflows/connections` | admin | `{ name, kind, description?, config?, secrets? }` → 201 |
| GET / PUT / DELETE | `/workflows/connections/:id` | viewer / admin / admin | Read, change or delete (409 while steps use it) |
| POST | `/workflows/connections/test` | admin | Test unsaved settings (`id` to reuse a saved connection's secrets) |
| POST | `/workflows/connections/:id/test` | admin | Test a saved connection |
| POST | `/workflows/hooks/:token` (no `/api/v1`) | public | [Webhook](#webhooks) |

### Create a workflow

```sh
curl -X POST "https://opsvorn.example.com/api/v1/workflows" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "Content-Type: application/json" \
  -d @- <<'EOF'
{
  "name": "Note error logs on critical alerts",
  "team": "SRE",
  "tags": ["context"],
  "definition": {
    "trigger": { "type": "alert", "events": ["created"], "severities": ["critical"] },
    "steps": [
      {
        "id": "logs", "kind": "action", "name": "Find error logs", "action": "opsvorn.logs.search",
        "inputs": { "query": "service:{{trigger.service.name}} status:error", "limit": 20, "windowMinutes": 30 }
      },
      {
        "id": "note", "kind": "action", "name": "Note them on the alert", "action": "opsvorn.alert.note",
        "inputs": {
          "alertId": "{{trigger.alert.id}}",
          "message": "{{steps.logs.output.count}} error lines in 30 min. Most frequent:\n{{steps.logs.output.top | pluck('message') | slice(0, 3) | join('\n')}}"
        }
      }
    ]
  }
}
EOF
```

The answer is `{ workflow, issues }`. The workflow is turned on unless the request says
`"enabled": false`; a definition with errors is stored turned off and the errors are in `issues`.

### Run a runbook

```sh
curl -X POST "https://opsvorn.example.com/api/v1/workflows/$WORKFLOW_ID/run" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "inputs": { "processor": "adyen", "percent": 100, "reason": "Stripe charges time out" }, "incidentId": "INC-2" }'
```

`incidentId` takes the incident's id or its key (`INC-2`) and `alertId` an alert number. They add
`trigger.incident`, or `trigger.alert` with its `service` and `monitor`, to the run's trigger, so
steps written for alert or incident triggers work unchanged. The answer (202) is the run summary:
`{ id, number, status, triggerLabel, … }`. Follow it with `GET /workflows/runs/:id` or open
`/workflows/runs/:id` in the browser.

A [quality gate](quality-gates.md#roll-back-automatically) starts the workflow of its rule in the same way
when a deployment fails the check. It adds `trigger.gate` (`service`, `env`, `version`, `repo`, `sha`,
`rule`, `summary`, `url`), so the workflow can roll that version back.

### Decide an approval

```sh
curl "https://opsvorn.example.com/api/v1/workflows/approvals?mine=true" -H "Authorization: Bearer $OPSVORN_API_KEY"
curl -X POST "https://opsvorn.example.com/api/v1/workflows/approvals/$APPROVAL_ID" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "decision": "approve", "comment": "Stripe status page confirms the outage." }'
```

Deciding twice, or after the approval expired, is a 409. Deciding when you are not allowed to is a
403.

### Re-run from a step

```sh
curl -X POST "https://opsvorn.example.com/api/v1/workflows/runs/$RUN_ID/rerun" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H "Content-Type: application/json" \
  -d '{ "fromStep": "failover", "latest": true }'
```

The original run must be finished. `fromStep` must be a top-level step; the steps before it must
have succeeded, been skipped or had their error handled in the original run, and are copied instead
of run again. With `latest`, the new run uses the current version of the workflow, which must be
free of errors.

### Add a connection

```sh
curl -X POST "https://opsvorn.example.com/api/v1/workflows/connections" \
  -H "Authorization: Bearer $OPSVORN_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{ "name": "Flag service", "kind": "http",
        "config": { "baseUrl": "https://flags.internal.acme.dev", "authType": "bearer" },
        "secrets": { "token": "'"$FLAGS_TOKEN"'" } }'
```

## Realtime

Workflow pages poll rather than listen to the event bus: the run page every 1.2 seconds while the
run is active, run lists every 2 seconds while a run is active (20 otherwise), approvals every 15
seconds, the trigger log every 10 and the workflow list every 30.

## Web UI

| Route | Page |
| --- | --- |
| `/workflows` | List with the trigger, last run, 14 days of runs, success rate and the switch; search, trigger and on/off filters |
| `/workflows/new`, `/workflows/:id/edit` | Builder: the canvas (trigger card, steps, branches), the step panel with the data picker, the step picker, problems, undo and redo, JSON editing, Run |
| `/workflows/:id` | Workflow: runs, versions, trigger details (webhook URL, next scheduled run), steps |
| `/workflows/runs`, `/workflows/runs/:runId` | Runs across workflows (`?status=`, `?trigger=`, `?workflow=`), and one run: the step timeline with inputs, outputs and logs, approvals, the trigger payload, cancel, re-run and restart from a step |
| `/workflows/approvals` | Waiting and decided approvals |
| `/workflows/runbooks`, `/workflows/runbooks/:id` | Runbooks, and one runbook's form, steps and recent runs |
| `/workflows/templates` | Templates with a preview |
| `/workflows/connections` | Connections (admins edit them) |
| `/workflows/events` | Trigger log |

Other pages use `RunWorkflowButton` (`pages/workflows/RunModal.tsx`): the alert and incident pages
show a Run workflow button that searches every workflow (those that react to alerts, or incidents,
first, then runbooks), asks for the chosen one's inputs and passes the alert or incident along.

## Data model

| Table | Holds |
| --- | --- |
| `workflows` | The current definition and version, `trigger_type`, `enabled`, `runbook`, `team`, `tags`, the webhook token (unique) and sealed signing secret, and `next_run_at` for schedules |
| `workflow_versions` | Every saved definition, keyed by `(workflow_id, version)`, with a note |
| `workflow_runs` | Runs: a global serial `number`, the version, status, `trigger_kind` (`manual`, `alert`, `incident`, `monitor`, `schedule`, `webhook`, `rerun`), the trigger payload, `trigger_key` (unique per workflow, which makes triggers idempotent), the linked alert and incident, `wake_at`, the lease (`lease_owner`, `lease_until`) and `rerun_of` / `rerun_from` |
| `workflow_steps` | Durable step state keyed by `(run_id, path)`. Paths name the place in the tree: `notify`, `decide/notify` (inside an if, switch or parallel step), `each[2]/restart` (the third for-each item), `restart!/page` (error steps). Input, output, error, `handled`, attempt, logs and timing. |
| `workflow_approvals` | Approvals: `pending`, `approved`, `rejected`, `expired` or `cancelled`; unique per `(run_id, path)` |
| `workflow_events` | The trigger inbox (trigger log). `key` is unique (`alert:42:created`, `monitor:<id>:down:<at>`…); status `pending`, `processing` or `done`, with attempts and notes |
| `workflow_connections` | Connections: kind, settings and the sealed secrets |

## Dev data

```sh
PORT=4017 pnpm --filter @opsvorn/server exec tsx scripts/dev-workflows.ts
```

This starts Opsvorn on an in-memory database with a team of four, on-call rotations, escalation
policies, services and channels, monitors against a small fake shop whose card payments API is
failing right now, the live card-payments incident, two hours of service logs, and the workflows
demo (`scripts/demo-workflows.ts`, also part of `pnpm demo`):

- six connections (Flag service, Acme shop API, Payments admin API, the shop-prod Kubernetes
  cluster, GitHub (acme) and Slack #ops) pointing at the fake shop and a fake platform API that the
  script serves itself, so steps really call something;
- ten workflows: all five templates, plus "Re-check monitors that go down", "Open a follow-up issue
  for resolved incidents", "Record deploys from CI" (webhook), and the runbooks "Check storefront
  health" and "Fail over card payments";
- a month of run history with retries, handled errors, approvals (approved, rejected, timed out),
  for-each and parallel steps;
- a "Fail over card payments" run waiting for approval on the live incident. Approving it in the UI
  resumes it in the real engine.

Sign in as `dev@example.com` (Ada Lovelace, the owner), `grace@example.com` (admin), or
`alan@example.com` and `katherine@example.com` (responders). Every password is `opsvorn-dev-pass`.

## Limits

| Limit | Value |
| --- | --- |
| Steps per workflow | 200 |
| Nesting depth (branches, loops, error steps) | 8 |
| Definition size | 256 KB |
| For-each items | 1,000 |
| For-each concurrency | 20 |
| Retries per step | 10, with delays up to 1 hour |
| Step timeout | 1 hour (scripts 5 seconds) |
| Waits and approval timeouts | 7 days |
| Inputs | 30 |
| Runs of one workflow at once | 5 by default, 50 max (the rest queue) |
| Automatic runs per workflow | 60 a minute |
| Workflow chains | 3 levels |
| Expressions | 4,000 characters |
| Step logs | 200 lines of 2,000 characters |
| Step output, script output | 512 KB |
| HTTP response read by a step | 1 MB |
| Webhook body | 1 MB; 60 requests a minute per URL, 600 per client address |
| Name, description | 120, 4,000 characters |
| Tags | 20, 40 characters each |
| Version note, approval comment | 500, 2,000 characters |
| History | Runs 30 days; trigger log 7 days (incident events 90 days) |

## Known limitations

- **HTTP steps can reach internal networks** by default. Cloud metadata and link-local addresses
  are always refused, even through a DNS name or an IPv4-mapped or NAT64 address. Set
  `OPSVORN_OUTBOUND_PRIVATE=deny` to refuse private networks too, with exceptions in
  `OPSVORN_OUTBOUND_ALLOW`. Only responders and above can edit workflows and only admins can add
  connections.
- **Scripts are sandboxed with `node:vm`**, which is not a security boundary against a determined
  attacker; that is why only admins can store them. Code generation from strings is off, and any
  script containing the word `import` (even in a string or comment) is refused, because a dynamic
  `import()` would hand the script a function from the server's realm. Write `'imp' + 'ort'` if a
  string needs the word.
- **Rate limits are per instance.** The 60 runs a minute per workflow and the webhook limits are
  counted in memory, so a cluster of N instances allows up to N times as much.
- **Workflow pages poll**; they don't use the realtime stream yet.
- **Approvers are not paged.** Approval requests go to the step's channels and the Approvals tab,
  not to people's contact methods.
- **Incident timeline entries written by a workflow** have no user; they are attributed by the
  workflow's name.
- **The builder's unsaved-changes guard** covers in-app navigation and closing the tab, not the
  browser's Back button.
- **Demo history is simulated**: the backfilled runs of `pnpm demo` had no side effects; only runs
  started while the demo is running call the fake platform API.
