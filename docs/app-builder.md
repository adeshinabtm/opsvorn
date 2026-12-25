# App Builder

The App builder makes small internal tools without a deploy: a triage console for one service, a form
that pages the right team, a maintenance scheduler, a "restart this pod" button that asks for the pod
name first. An **app** is a page of **components** (tables, charts, inputs, buttons, Opsvorn widgets)
on a grid, bound to **queries** that read Opsvorn telemetry, on-call data, HTTP APIs and Kubernetes, and
to **actions** that change something (acknowledge, resolve, declare an incident, page, run a workflow,
call an API). Components and queries are wired together with `{{ }}` **expressions**, which are
evaluated by a small interpreter, never `eval`. Actions are run by the server: it checks
permissions, asks for confirmation, routes risky ones through an **approval**, and writes every one to
the audit log. Apps can be opened from alerts and incidents with that context filled in, and eight
templates cover common on-call jobs.

| Piece | Where |
| --- | --- |
| Model, component catalog, provider metadata, access rules, lint (shared with the web UI as `@shared/appbuilder`) | `apps/server/src/shared/appbuilder.ts` |
| Expression language: tokenizer, parser, interpreter, function library, templates | `apps/server/src/shared/appbuilder-expr.ts` |
| Linear-time regular expressions used by `matches()` | `apps/server/src/shared/appbuilder-regex.ts` |
| Editor operations (add, move, rename with reference rewriting, duplicate, delete) | `apps/server/src/shared/appbuilder-edit.ts` |
| Store: apps, drafts, versions, access, favorites, usage | `apps/server/src/appbuilder/store.ts` |
| Running a query or action (re-rendering, access, confirmation, approval, rate limits, recording) | `appbuilder/run.ts`, `appbuilder/execute.ts` |
| Approvals | `appbuilder/approvals.ts` |
| Context loading (alert, incident, service, URL params) and launch rules | `appbuilder/context.ts`, `appbuilder/store.ts` |
| Providers | `appbuilder/providers-opsvorn.ts`, `providers-telemetry.ts`, `providers-net.ts`; the registry is in `providers.ts` and the provider contract in `provider-core.ts` |
| JavaScript sandbox (worker threads with `node:vm`) | `appbuilder/sandbox.ts`, `appbuilder/sandbox-worker.cjs` |
| Templates | `appbuilder/templates.ts` |
| Request validation | `appbuilder/schema.ts` |
| Background work: expiring approvals, retention, approval notifications | `appbuilder/runtime.ts`, `appbuilder/state.ts` |
| HTTP API (`/api/v1/apps/*`) | `apps/server/src/api/appbuilder.ts` |
| Tables | `apps/server/src/db/schema.ts` (`apps`, `app_versions`, `app_runs`, `app_approvals`, `app_favorites`, `app_usage`) |
| Web UI (`/app-builder/*`): list, viewer, editor, approvals, activity, analytics, templates, connections | `apps/web/src/pages/app-builder/` |
| App runtime in the browser (scope, query runner, event actions, component renderers) | `apps/web/src/pages/app-builder/runtime/` |
| Tests | `apps/server/test/appbuilder*.test.ts` |
| Dev data | `apps/server/scripts/dev-appbuilder.ts`, `apps/server/scripts/demo-appbuilder.ts` |

## Concepts

### Apps, drafts and versions

An app has a name, a description, an icon, a folder, an owner, an owning team, access rules and a
**definition**:

```json
{
  "version": 1,
  "components": [{ "id": "alertsTable", "type": "table", "layout": { "x": 0, "y": 2, "w": 8, "h": 9 }, "props": { "data": "{{ alerts.data }}" } }],
  "queries": [{ "id": "alerts", "provider": "opsvorn.alerts.list", "inputs": { "status": "open" }, "trigger": "load" }],
  "state": [{ "name": "selectedIds", "initial": [] }],
  "settings": { "maxWidth": "wide", "params": [], "launch": { "alerts": true } }
}
```

Editors change the **draft**, which the editor saves automatically. People who use the app see the
**published version**: publishing copies the draft into a new numbered version, with an optional note.
Publish stays disabled while the draft matches the live version. Any version can be viewed, copied
into the draft, or rolled back to; a rollback publishes that version again as a new number, so
history only ever grows. Saves carry the revision the editor loaded, and a save over someone else's
newer change gets a 409 and a prompt to reload. An app that has never been published is visible only
to its editors.

Definitions are checked by a lint (`lintApp`) on every save and in the editor. Errors block publishing
but not saving the draft; warnings never block. The lint covers names, unknown component types or
providers, expressions that don't parse, references to names that don't exist (a warning), events a
component doesn't have, actions without a manual trigger or with a templated HTTP method, queries
that read their own result, refresh intervals, size limits, layout outside the grid, and
parent/child mistakes such as a tab slot that doesn't exist. Missing required inputs are reported
when the query runs.

### Layout

The page is a 12-column grid with 36 px rows and 10 px gaps. Containers, tabs, forms and modals hold
their own 12-column grids, so layouts nest. Components can be hidden by an expression (`hidden`) or on
narrow screens (`mobileHidden`). The app width is narrow, wide or full.

### Components

Every component has an `id` that expressions use (`ordersTable.selectedRow`), typed properties (any
property can be a `{{ }}` template), and events that run [event actions](#state-and-event-handlers).

| Category | Components | What they expose |
| --- | --- | --- |
| Data | `text` (Markdown), `stat`, `table`, `list`, `keyValue`, `json`, `statusBadge` | `table`: `selectedRow`, `selectedRows`, `selectedIndex`, `searchText`, `page`; `list`: `selectedItem`, `selectedIndex` |
| Charts | `timeseries`, `barChart`, `pieChart` | `selectedBar`, `selectedSlice` |
| Inputs | `textInput`, `numberInput`, `select`, `multiselect`, `dateRange`, `toggle`, `textarea`, `jsonEditor` | `value` and `valid`; `select`: `selectedOption`; `dateRange`: `from`, `to`; `jsonEditor`: `text` |
| Layout | `container`, `tabs`, `modal`, `form` | `tabs`: `activeTab`; `modal`: `open`; `form`: `data` (its inputs by id) and `valid` |
| Actions | `button`, `buttonGroup` | `buttonGroup`: `lastClicked` |
| Media | `iframe` (only origins listed in the app settings), `image` | |
| Opsvorn | `alertList`, `monitorGrid`, `logsViewer`, `onCall` | `selectedAlert`, `selectedMonitor`, `selectedLog`, `selectedSchedule` |

Table columns have a key, a label, an optional template (`{{ row.author || row.source }}`) and a
format: `text`, `number`, `percent` (0–100), `bytes`, `duration` (milliseconds), `currency`,
`datetime`, `relative`, `badge`, `boolean`, `link` or `json`. Tables also have search, paging,
single or multiple selection and row actions, with `rowClick`, `selectionChange` and `rowAction`
events.

Plugins can add components of type `custom:<name>` (see [Extending](#extending)).

### Queries and actions

A query calls a **provider** with inputs. Inputs are templates: `{{ serviceSelect.value }}`. Every
query is either a **read** or an **action**. The provider decides which: `http.request` is a read for
GET and HEAD (and when no method is set) and an action for anything else. Reads can run on their
own; actions never do.

| Trigger | Runs |
| --- | --- |
| `load` | When the app opens, and when someone refreshes it |
| `change` | On open, and again 300 ms after any value it reads changes (a filter input, a selected row) |
| `interval` | On open, then every `intervalSeconds` (5 s to 1 day) while the app is visible |
| `manual` | Only when an event handler runs it. Actions must use this trigger. |

The result is available as `<query>.data`, with `loading`, `error`, `status`, `ranAt`, `durationMs`
and `truncated` next to it. A query may have a `transform` (JavaScript, see below), a timeout
(15 s by default, at most 60 s), and `onSuccess` and `onFailure` event actions. Results are capped at
2 MB of JSON.

**Providers.** `GET /api/v1/apps/providers` lists them with their fields, and the editor builds its
forms from that list. List fields (alerts, monitors, people…) take typed entries or one expression
that gives a list, such as `{{ alertsTable.selectedRows.pluck('id') }}`; text is split on commas, and
rows picked in a table count as their `id`.

| Category | Reads | Actions |
| --- | --- | --- |
| Alerts & incidents | `opsvorn.alerts.list`, `opsvorn.alert.get`, `opsvorn.incidents.list`, `opsvorn.incident.get` | `opsvorn.alert.ack`, `.resolve`, `.escalate`, `.note`, `opsvorn.page`, `opsvorn.incident.declare`, `.update`, `.status`, `.note`, `.page` |
| On-call | `opsvorn.oncall.now`, `opsvorn.schedules.list`, `opsvorn.policies.list`, `opsvorn.users.list`, `opsvorn.teams.list` | `opsvorn.oncall.override` |
| Monitors | `opsvorn.monitors.list` | `opsvorn.monitor.check`, `opsvorn.monitor.pause`, `opsvorn.monitor.resume`, `opsvorn.maintenance.create` |
| Telemetry | `telemetry.query` (metrics, logs and spans through the query seam; `stepSeconds` widens the buckets), `logs.search`, `spans.search`, `cost.query`, `opsvorn.changes.list` | `opsvorn.changes.record` (a change event with source `app`) |
| Workflows | `opsvorn.workflows.list`, `opsvorn.workflow.runs` | `opsvorn.workflow.run` |
| Opsvorn | `opsvorn.services.list`, `opsvorn.channels.list`, `opsvorn.flags.list`, `opsvorn.summary` | `opsvorn.flag.toggle`, `opsvorn.notify` |
| HTTP | `http.request` (GET, HEAD) | `http.request` (POST, PUT, PATCH, DELETE) |
| Kubernetes | `k8s.pods`, `k8s.nodes` | `k8s.delete_pod`, `k8s.cordon`, `k8s.drain`, `k8s.restart`, `k8s.scale` |
| AWS, GitHub, Slack | | `aws.ec2.reboot`, `aws.lambda.invoke`, `aws.ssm.command`, `github.issue`, `github.dispatch`, `slack.message` |
| Transform | `js.transform` | |

Each provider uses the permission of the thing it touches. For example, `opsvorn.alert.ack` needs
`alerts.ack`, `opsvorn.incident.declare` needs `incidents.declare`, `opsvorn.workflow.run` needs
`workflows.run`, and `opsvorn.flag.toggle` needs `telemetry.write` and the responder role, like the
flags page. So an app never lets someone do more than they could elsewhere in Opsvorn.

**Connections.** HTTP, Kubernetes, AWS, GitHub and Slack providers use the **workflow connections**
(Workflows → Connections). Apps never store credentials of their own: the server loads the
connection, adds its credentials and returns only the result. `http.request` paths resolve under the
connection's base URL and cannot leave it. Encoded dots and slashes, credentials in URLs and
transport headers are refused, as are cloud metadata and link-local addresses on every resolved
address. The AWS, GitHub, Slack, `k8s.restart` and `k8s.scale` actions run the workflow action
handlers themselves, so they behave exactly like the matching workflow steps. `/app-builder/connections`
lists the connections an app can use and links to where they are managed.

**Workflows and runbooks.** A button can start any workflow or runbook with `opsvorn.workflow.run`
(the workflow id or name, plus its inputs). The run goes through the workflow engine like its own Run
button: inputs are validated against the workflow's input form, the alert or incident the app was
opened from is passed as the trigger (unless `withContext` is off), and the run's approvals, retries
and history are the workflow's. The action returns the run id, number, status and link, and
`opsvorn.workflow.runs` shows recent runs.

### State and event handlers

**State variables** (`state.selectedIds`) hold values that aren't any component's, with an optional
initial value. Event handlers are lists of steps, each with an optional `when` condition:

| Step | Does |
| --- | --- |
| `run` | Runs a query or action, with nested `onSuccess` and `onFailure` steps |
| `refresh` | Re-runs reads |
| `setState`, `setValue` | Sets a state variable or an input's value |
| `toast` | Shows a message (info, success, warning or danger) |
| `openModal`, `closeModal` | Shows or hides a modal |
| `navigate` | Opens another app (with params) or an Opsvorn page |
| `openUrl` | Opens an http(s) link |
| `resetForm` | Puts a form's inputs back to their defaults |
| `copy` | Copies text to the clipboard |

Handlers can have up to 25 steps, nested at most three deep. Inside a handler, `event` holds the
event's data: the clicked row, the chosen menu item, the submitted form.

### Expressions

Anything between `{{` and `}}` is an expression. A property that is just one expression keeps the
value's type (`{{ alerts.data }}` is a list); a property that mixes text and expressions becomes
text. The scope holds:

| Name | Value |
| --- | --- |
| `<component id>` | What the component exposes (`value`, `selectedRow`, `data`…) |
| `<query id>` | `data`, `loading`, `error`, `status`, `ranAt`, `durationMs`, `truncated` |
| `state` | State variables |
| `context` | `alert`, `incident` and `service` (when opened with one, otherwise `null`) and `params` (URL parameters) |
| `currentUser` | `id`, `name`, `email`, `role`, `teamIds` |
| `app` | `id`, `name`, `version` |
| `event`, `row`, `item`, `index`, `value` | Inside handlers, columns and list items |

The syntax is the workflows expression language plus four things:

```text
alerts.data | where('severity', 'critical') | count            pipes and helpers, as in workflows
{ title: alert.summary, sev }                                  object literals with shorthand keys
context.alert?.summary                                         optional chaining (all reads are null-safe)
rows.filter(r => r.status == 'firing').map(r => r.id)          lambdas, as arguments of list helpers
errorRate.data.value.round(2)                                  method calls: x.fn(a) is fn(x, a)
```

The library has about 100 functions, grouped as text, numbers, lists, objects, dates and logic:
`formatNumber`, `formatBytes`, `formatDuration`, `percent`, `sortBy`, `groupBy`, `countBy`,
`sumBy`, `pluck`, `where`, `formatDate`, `ago`, `dateAdd`, `matches` and more. The editor shows the
whole list (`FUNCTION_DOCS`) in the State panel next to a tree of every name in scope, and every
template field previews its value, or its error, against the running app.

**Safety.** Expressions run in a hand-written tokenizer, parser and tree-walking interpreter. There
is no `eval`, no `Function`, and no call into host methods. Only own data properties are read: no
`__proto__`, `constructor` or `prototype`. There is no assignment, no loops and no recursion. Every
evaluation runs inside a budget of 250,000 steps and 250 ms, plus caps on text length, list length
and total allocation. `matches()` uses a linear-time regex engine without backreferences or
lookarounds, so a regex can't hang the page. The same code runs in the browser and on the server, and
`test/appbuilder-expr.test.ts` holds the escape suite: prototype walks, constructor tricks, getter
abuse, ReDoS patterns and budget exhaustion.

**Why not the workflows grammar as is.** App properties need object literals (chart series, `navigate`
params), lambdas for list work in table columns, and method-call chaining. They also need to run
thousands of times per second in the browser under a hard budget. The app language is therefore a
**compatible superset**: every workflows expression means the same here (it reuses `getProp` and
`truthy` from `@shared/workflow-expr`), and the extras are opt-in syntax.

### JavaScript

When expressions aren't enough, a query's `transform` or the `js.transform` provider runs a
JavaScript function body. It gets `data`, `currentUser`, `app` and `context` (a query's transform also
gets the query's rendered `inputs`), and it returns the new data. The code runs on the server in a pool of two worker threads. Each job gets a
fresh `node:vm` context with ECMAScript built-ins only, and data crosses the boundary as JSON text.
String code generation, dynamic `import()`, WebAssembly, shared memory, timers, the network and the
file system are unavailable. The worker enforces a hard deadline (1 s by default, at most 10 s) by
terminating the thread, and limits each thread to 128 MB of heap. Queues are bounded and inputs and
outputs have size caps. `console.log` output comes back with the result. The escape suite is in
`test/appbuilder-sandbox.test.ts`.

## Making actions safe

Every query run goes through the server. The browser sends only the values the query's templates read
(component values, state, the `event`). The server takes the query from the stored definition, loads
`context`, `currentUser` and `app` itself, and renders the inputs again. A page can't run a query
that isn't in the app, or claim to be someone else or to come from an alert it wasn't opened from.
Then, for actions:

1. **Permissions.** The user needs `apps.run`, use access to the app, and the provider's own
   permission. A query can add a minimum role (`requiresRole`). Team API keys can read but never act.
2. **Confirmation.** `confirm.required` shows a dialog with a rendered title and message;
   `typeToConfirm` makes the user type a rendered value, such as the node name. The server enforces it:
   an unconfirmed request gets `428` and runs nothing.
3. **Approval.** With `approval.required`, running the action files a **request** instead of running
   it. The request seals the exact provider, inputs and context that were rendered, and an approver
   later runs exactly that snapshot, not whatever the app holds by then. Approvers are the listed
   users, or anyone with `minRole` (admins always qualify). Nobody can approve their own request.
   Approving runs the action with the **approver's** authority, so the approver must be allowed to
   run it themselves. Requests expire after `expiresMinutes` (at most 7 days). New requests are sent to
   the chosen notification channels with a link to `/app-builder/approvals?id=…`. The requester or an
   admin can cancel a request. Decisions, comments and results are kept on the request. Approvals
   also apply when an editor runs the draft.
4. **Rate limits.** Each user can make 600 runs a minute, and 30 actions a minute in each app (in
   memory, per server).
5. **Records.** Every action, and every read that fails, is written to `app_runs` with the user,
   version, inputs (secrets redacted), outcome and duration. Actions also go to the audit log as
   `app.action.run`. Internal errors are logged on the server and shown to app users as a generic
   failure.

The editor shows each action's safety in the query panel: its kind, the permission it needs, its
confirmation and its approval.

## Sharing and permissions

| Permission | Lets you | Built-in roles |
| --- | --- | --- |
| `apps.write` | Create, edit, publish, import and share apps | responder and above |
| `apps.run` | Open apps and run their queries and actions (each action also needs its own permission) | viewer and above |
| `workflows.run` (from workflows) | Start workflows and runbooks from an app button | responder and above |

On top of the permissions, each app has two **access rules**, *use* and *edit*. Each rule is a
minimum role, plus optional teams and users that may use or edit it whatever their role. The defaults
are viewer and above for use, and responder and above for edit. The owner, members of the owning team,
and admins can always edit, as long as their role has `apps.write`. People who can't edit only see
published apps. Changes to access are
audited as `app.access`.

The **View as role** switch in the editor previews how templates render for another role (for
example, a button hidden with `{{ currentUser.role == 'viewer' }}`). The server still checks the real
user on every run.

## Opening apps from alerts and incidents

An app's settings can offer it on alert pages, on incident pages, or both, for all services or only
some, and for all severities or only some. `GET /api/v1/apps/launchers?alertId=` (or `incidentId=`)
returns the apps whose rules match, with a link such as `/app-builder/apps/<id>?alertId=42`. When the
app opens, the server loads that alert or incident, checking the user may see it, into
`context.alert` (with its `service` and `monitor`) or `context.incident`. A `service` parameter (an id
or a name) fills `context.service`. Queries and actions can then use `{{ context.alert.id }}`.

Apps can also declare **parameters** (`settings.params`). An app opened without a required parameter
asks for it first. The parameter names `alertId`, `incidentId`, `service` and `preview` are reserved
for context.

For other pages, `apps/web/src/pages/app-builder/AppLaunchMenu.tsx` exports:

- `<AppLaunchMenu alertId={…} />` or `<AppLaunchMenu incidentId={…} />`: an "Open in app" menu that
  renders nothing when no app matches.
- `<AppWidget appId="…" context={{ service: 'checkout' }} />`: an app rendered inline, for dashboards
  and service pages.

`/app-builder/apps/<id>/embed` renders an app without Opsvorn's navigation, for full-screen use.

## Activity and analytics

- **Activity** (`/app-builder/runs`): every action and failed read, with who ran it, from which
  version, the inputs, the result or error, and the approval it came from. A run that was sent for
  approval shows where the request stands now (pending, approved, rejected, expired or cancelled).
  Builders see their apps; everyone sees their own runs.
- **Analytics** (`/app-builder/analytics`): opens, unique users, reads, actions and errors per day,
  per app and per user, for up to 90 days.
- **Audit log**: `app.create`, `app.update`, `app.publish`, `app.rollback`, `app.duplicate`,
  `app.import`, `app.delete`, `app.access`, `app.open`, `app.action.run`, `app.approval.approve`,
  `app.approval.reject` and `app.approval.cancel`. Draft autosaves are audited at most once every 10
  minutes per user and app.
- **Retention**: runs are kept 90 days, decided approvals 180 days, and usage counters 400 days.

## Templates

`/app-builder/templates` creates an app from a template. The new app is an ordinary app you can change
and then publish.

| Template | Does |
| --- | --- |
| Alert triage console | Filter open alerts, then acknowledge, escalate or resolve several at once. Offered on alert pages. |
| Incident commander panel | Facts, who is on call, status updates, timeline notes and paging more responders. Offered on incident pages. |
| Maintenance window scheduler | Pick monitors and start a maintenance window that suppresses their alerts; pause, resume or check monitors. |
| On-call override request | Ask to join or take over a schedule; an admin approves before the override is created. |
| Kubernetes pod restarter | List pods, spot crash loops and restart one after typing its name. |
| Feature flag toggler | Search flags, see what each environment serves and flip one with a comment. |
| Cost by team viewer | Cloud spend by team, service, provider, account or region, with the change against the previous period. |
| Runbook: drain a node | Cordon, drain (after typing the node name), run a follow-up runbook and uncordon, recording a change event. |

Apps can also be exported to JSON (`GET /apps/:id/export`) and imported elsewhere
(`POST /apps/import`). Connections, approvers, approval channels and "Open in app" services are
referenced by id. Import keeps the ones that exist in the target workspace, clears the rest, and
returns a warning for each one, so the builder knows what to pick again.

## Extending

Server-side, `appbuilder/providers.ts` exports:

- `registerQueryProvider(reg)` and `registerActionProvider(reg)` add a provider: an id such as
  `acme.restart`, a label, fields, a permission or minimum role, and a `run(call)` function. The
  runner adds confirmation, approval, permissions, timeouts, records and audit around `run`.
- `registerConnectionProvider(p)` adds a source of connections. Workflow connections are the built-in
  one.

In the browser, `registerCustomComponent(name, renderer)` from
`apps/web/src/pages/app-builder/runtime/registry.tsx` adds a `custom:<name>` component. It gets the
same render props as built-in components.

## HTTP API

All routes are under `/api/v1`.

| Method and path | Does |
| --- | --- |
| `GET /apps` | Apps you can use (`?q=`, `folder`, `favorites`), with your rights on each |
| `POST /apps` | Create an app (empty, or from `templateId`) |
| `GET /apps/:id` · `PUT /apps/:id` · `DELETE /apps/:id` | Read (draft for editors, live version for users), save (draft, details, `ownerId` and `ownerTeamId`, with `revision`), delete |
| `POST /apps/:id/publish` · `POST /apps/:id/rollback` · `POST /apps/:id/duplicate` | Publish the draft, roll back to a version, copy the app |
| `GET /apps/:id/versions` · `GET /apps/:id/versions/:version` | Version history and one version's definition |
| `PUT /apps/:id/access` | Set who can use and who can edit |
| `PUT /apps/:id/favorite` · `DELETE /apps/:id/favorite` | Star or unstar |
| `GET /apps/:id/export` · `POST /apps/import` | Export and import JSON |
| `GET /apps/:id/context` | Load the context for `alertId`, `incidentId`, `service` and params |
| `POST /apps/:id/views` | Count an open (analytics and `app.open`) |
| `POST /apps/:id/run/:name` | Run a query or action: `{ version, scope, context, confirmed, confirmText, reason }` |
| `GET /apps/approvals` · `GET /apps/approvals/:id` | Requests (`status`, `appId`, `decidable`) and one request |
| `POST /apps/approvals/:id/decide` · `POST /apps/approvals/:id/cancel` | Approve or reject (`decision`, `comment`); withdraw |
| `GET /apps/launchers` | Apps offered for an `alertId` or `incidentId` |
| `GET /apps/runs` · `GET /apps/analytics` | Activity and usage |
| `GET /apps/providers` · `GET /apps/components` · `GET /apps/templates` · `GET /apps/templates/:key` · `GET /apps/connections` | Catalogs for the editor |
| `POST /apps/validate` | Lint a definition without saving |

A run returns `{ status, kind, data, error, durationMs, logs, truncated }` for a read or an action.
It returns `{ status: 'pending_approval', approvalId }` when an approval was filed. An unconfirmed
action returns `428` with a message saying what confirmation it needs.

## Data model

| Table | Holds |
| --- | --- |
| `apps` | Name, description, icon, folder, owner, owning team, access rules, the draft, the live version number and a revision counter |
| `app_versions` | Every published definition, with its note and author |
| `app_runs` | Actions and failed reads (status `ok`, `error`, `denied` or `pending_approval`) |
| `app_approvals` | Requests with the sealed snapshot (AES-256-GCM under the instance secret), redacted inputs for display, the decision, comment, result or error |
| `app_favorites` | Stars per user |
| `app_usage` | Daily counters per app and user: opens, reads, actions, errors |

## Limits

| Limit | Value |
| --- | --- |
| Components, queries, state variables per app | 300, 100, 100 |
| Definition size | 1 MB |
| Steps per event handler; nesting | 25; 3 levels |
| Expression length; template length | 4,000; 100,000 characters |
| Expression budget | 250,000 steps, 250 ms |
| Query timeout | 15 s by default, at most 60 s |
| Query result | 2 MB of JSON |
| JavaScript | 20,000 characters of code; 1 s by default (at most 10 s); 128 MB heap; 5 MB of input |
| Interval queries | Every 5 s to 1 day |
| Runs per user per minute | 600 in total, and 30 actions in each app |
| Approval lifetime | Up to 7 days |

## Dev data and the demo

```sh
PORT=4055 pnpm --filter @opsvorn/server exec tsx scripts/dev-appbuilder.ts
```

This starts Opsvorn in memory with people, teams, schedules, services, monitors and three Checkout
alerts. It adds two hours of checkout spans around a bad deploy (the error rate steps from about
0.6 % to 6 % at version 2.15.0), deploy change events and 90 days of cost data. Then it seeds four
apps:

- a **Checkout triage console** built from the alert-triage template, with an error-rate chart and a
  deploys table, offered on Checkout alerts;
- a **Maintenance scheduler**;
- an **On-call override request**, with Alan's request to cover Grace waiting for approval;
- a **Cost by team viewer**.

It also adds 14 days of usage, runs and two decided approvals. Sign in as `dev@example.com` with the
password `opsvorn-dev-pass`. The same seed (`scripts/demo-appbuilder.ts`) runs as part of `pnpm demo`.
