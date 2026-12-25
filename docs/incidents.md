# Incidents

Incident management turns "something is wrong" into a coordinated response. You **declare** an
incident from an alert, a monitor, a service, a status page or from scratch. You give it a severity,
a commander and other roles, and **page** responders through the same escalation policies alerts use.
The **timeline** fills itself from alert, monitor, paging and notification activity; responders add
notes and pin links next to it. **Tasks** track the work during the incident and **follow-ups** the
work after it. **Status updates** go to the public status page when the incident is published.
When it is over, Opsvorn drafts the **postmortem** and rolls the incident into **analytics** (time to
detect, acknowledge and resolve).

| Piece | Where |
| --- | --- |
| Lifecycle rules, severities, tags, rule matching, postmortem template, analytics math (shared with the web UI as `@shared/incidents`) | `apps/server/src/shared/incidents.ts` |
| Declaring and updating, status updates, linking alerts and monitors, private visibility, list queries, serializers, bus sync, backfill | `apps/server/src/engine/incidents.ts` |
| Timeline writes, settings storage, background work tracking | `engine/incident-core.ts` |
| Notes, pinned links, stars, tasks and follow-ups | `engine/incident-activity.ts` |
| Paging, alert log mirroring, channel messages, incident rules | `engine/incident-paging.ts` |
| Postmortems and analytics | `engine/incident-reports.ts` |
| HTTP API (`/api/v1/incidents/*`) | `apps/server/src/api/incidents.ts` |
| Public status page incidents | `apps/server/src/api/statuspages.ts` |
| Tables | `apps/server/src/db/schema.ts` (see [Data model](#data-model)) |
| Web UI (`/incidents/*`) | `apps/web/src/pages/incidents/` |
| Tests | `apps/server/test/incidents.test.ts` |
| Dev data | `apps/server/scripts/dev-incidents.ts` |

## Concepts

### Severity

| Severity | Meaning |
| --- | --- |
| SEV-1 | Critical: full outage, data loss or a security breach affecting many customers |
| SEV-2 | Major: core functionality is badly degraded for many customers |
| SEV-3 | Moderate: partial degradation, or a workaround exists |
| SEV-4 | Minor: limited impact on a small number of customers |
| SEV-5 | Low: cosmetic or internal-only issue |
| Unknown | Not assessed yet |

An incident declared from an alert takes its severity from the alert: critical → SEV-2,
high → SEV-3, warning → SEV-4, info → SEV-5. SEV-1 is always a human decision. Pages and channel
messages use the reverse mapping (SEV-1, SEV-2 and Unknown → critical, SEV-3 → high,
SEV-4 → warning, SEV-5 → info).

### State and public status

An incident has two lifecycle fields:

- **State** is what responders track: **active** (impact is ongoing), **stable** (impact is
  mitigated, the team is monitoring or finishing the fix) or **resolved**.
- **Status** is the public status-page status: investigating, identified, monitoring or resolved.

One invariant links them: the status is resolved exactly when the state is resolved, which is
exactly when `resolvedAt` is set. The rest follows from that:

| Change | Effect |
| --- | --- |
| State → resolved | Status → resolved. Sets `resolvedAt`, `stabilizedAt` (if not set yet) and ends ongoing customer impact. Closes every open page. |
| Resolved → active | Status → investigating. Customer impact that ended automatically at resolution is ongoing again. |
| Resolved → stable | Status → monitoring |
| Active ↔ stable | Status unchanged (it is a customer-facing message). Going stable sets `stabilizedAt`; going active again clears it. |
| "Resolved" status update | Resolves the incident |
| "Monitoring" update on an active incident | Makes it stable |
| Any other update on a resolved incident | Reopens it (monitoring → stable, anything else → active) |

Lifecycle timestamps:

| Field | Meaning |
| --- | --- |
| `detectedAt` | When the problem was first noticed: the earliest linked alert or down monitor, or the declaration time. Editable (not in the future). |
| `declaredAt` (`createdAt`) | When the incident was declared |
| `acknowledgedAt` | The first acknowledgement of a page or linked alert, at its real time (it can be before the declaration) |
| `stabilizedAt` | When it last went stable |
| `resolvedAt` | When it was resolved |
| `impactStartedAt`, `impactEndedAt` | The customer impact window, when `customerImpact` is set |

### Keys

Incidents are numbered in order: `INC-1`, `INC-2`… Every API path that takes an incident accepts its
uuid, `INC-42`, `inc-42` or `42`. The web UI uses `/incidents/INC-42`.

### Commander and roles

The **commander** runs the incident and defaults to whoever declared it. Two roles are built in,
**Communications lead** (stakeholders and the status page) and **Operations lead** (the technical
investigation). Admins can add up to 20 custom roles in Settings. Roles are stored as a map of role
key → user.

### Tags

Tags are lowercase `key:value` labels (`team:payments`, `region:eu`, `customer:acme`), up to 50 per
incident. A bare `key` is a valid tag too. Filters and rules match tags with patterns: `key:value`
matches exactly, and `key` or `key:*` matches any value of the key.

### Private incidents

Security incidents and other sensitive work can be **private**. A private incident is visible to
admins and to the people involved: whoever declared it, the commander, role holders, paged people
(directly or through a policy page) and task assignees. For everyone else it does not exist: lists,
counts, analytics and follow-ups leave it out, and its URL returns 404. Private incidents can't be
published to a status page, and incident rules match them only when the rule opts in with
`includePrivate`.

## Declaring an incident

Declare from the **Declare incident** button on the Incidents page, or from:

- an **alert** (the alert's actions menu): links the alert;
- a **monitor** (its actions menu): links the monitor;
- a **service**: prefills the service;
- a **status page** editor: prefills the status page.

Only the title is required, and even that is filled in when you declare from an alert or monitor.
Missing fields get these defaults:

| Field | Default |
| --- | --- |
| Title | The first alert's summary, or "<monitor> is down" (or "Problem with <monitor>") |
| Severity | From the first alert, otherwise Unknown |
| Services | The services of the linked alerts and monitors |
| Commander | Whoever declares it |
| Detected at | The earliest linked alert or down monitor, or now |
| State and status | Active, investigating |

The dialog can also:

- **page responders**: escalation policies and people, with a message;
- **notify channels** (Slack, email, webhooks…): they get the declaration and later state and
  severity changes;
- **publish** the incident on a status page, with affected components, impact, a public title and
  the first public update;
- mark the incident **private**.

When an incident is declared (unless it is declared already resolved), Opsvorn:

1. writes the declaration, the linked alerts' and monitors' signals and the first update to the
   timeline;
2. applies the [incident rules](#incident-rules);
3. pages the chosen policies and people;
4. sends the declaration to the chosen channels.

## Timeline

Every incident has one timeline. Opsvorn writes most of it; responders add notes and pin links.

| Group (UI filter) | Entry types |
| --- | --- |
| Notes | `note` (markdown), `link` (pinned dashboard, metric, logs, trace, runbook, war room or other link) |
| Changes | `declared`, `state`, `severity`, `role`, `field` (title, summary, services, tags, impact, publication…), `postmortem` |
| Signals | `alert_linked`, `alert_unlinked`, `alert` (alert activity), `monitor_linked`, `monitor_unlinked`, `monitor` (monitor state changes) |
| Paging | `paged`, `responder` (page activity), `notified` (channel deliveries), `rule` |
| Updates | `status_update` |
| Tasks | `task` |

- **Notes** are markdown. They can be backdated ("we saw errors at 14:02") but not dated in the
  future. Authors edit their own notes; authors and admins delete them.
- **Links** guess their kind from Opsvorn's URL layout (`/dashboards/…` is a dashboard, `/logs…`
  logs, `/apm/…` or `/traces/…` a trace) and from common meeting URLs (war room). Pinned links
  also show in the incident's Overview.
- **Entries written by Opsvorn** can't be edited or deleted.
- **Stars**: anyone who can respond can star any entry. Starred entries are highlighted and become
  the postmortem timeline.
- **Alert activity** of linked alerts (escalations, acknowledgements, resolution) is copied in from
  the alert log, from the time the incident was detected or the alert was linked, whichever is
  earlier. Page activity is copied for responder pages. Copying is idempotent (one entry per alert
  log row). It runs on alert bus events, after paging, and whenever the timeline is read, so
  escalation steps taken by the background escalation loop also show up.
- **Monitor state changes** of linked monitors are added while the incident is open.

`GET /incidents/:id/timeline` filters by `types`, `group` (comma lists) and `starred=1`.

## Linked alerts and monitors

Link any alert or monitor to an incident from the incident's Overview, and unlink it again. Linking
an alert copies its activity into the timeline, and its first acknowledgement can become the
incident's `acknowledgedAt`. Alert and monitor pages show the incidents they are linked to
("Related incidents"), and the incident list filters by `alertId` and `monitorId`. Linked alerts are
not resolved with the incident; they keep their own lifecycle.

## Status updates and status pages

**Status updates** (`POST /incidents/:id/updates`) carry a status and a message. They are public when
the incident is published on a status page and internal otherwise, and they drive the state as
described in [State and public status](#state-and-public-status).

Publishing is a field of the incident (`statusPageId`, `componentIds`, `impact`, `publicTitle`). The
status page shows only the public title (or the title), status, impact, components and the updates,
never internal fields or authors. When an incident is published later, or its status changes without
a message, Opsvorn posts a default public update for the new status. Private incidents are never shown.

The original status-page incident API keeps working: the same paths and payloads, with the new
fields added to the responses.

## Tasks and follow-ups

**Tasks** are the to-do list during the incident ("roll back the deploy", "tell support"). A task
can have an assignee, a due date and a description, and can be marked as a **follow-up**: work that
remains after the incident, such as fixing the root cause. Creating, assigning, completing and
deleting tasks is recorded on the timeline. A due date in the UI means the end of that day, in your
local time.

The **Follow-ups** page (`/incidents/follow-ups`) lists follow-ups across all incidents you can see:
open first, overdue and soonest-due first. Filter it by status, to your own, or show every task
rather than only follow-ups.

## Paging responders

The Responders tab (and the declare dialog) pages **escalation policies** and **people**. A page is
an ordinary alert, so it gets everything alerts already do: escalation steps, contact method rules,
acknowledgement by SMS, voice or links, and status updates.

- A **policy page** raises an alert on a dedicated service, "Incident paging: <policy>", which uses
  that policy. The alert escalates through the policy's steps.
- A **direct page** raises an alert on a dedicated "Incident paging" service without a policy and
  notifies the person's contact methods immediately. It does not escalate.
- Both dedicated services are created on first use. Pages are deduplicated: paging the same policy
  or person again while their page is open returns the existing responder.
- **Page again** escalates an open policy page to its next step, or notifies the person again. If the
  page is closed already, it sends a new one.
- **Release** closes one page (resolves its alert). Resolving or deleting the incident closes every
  open page.
- The page's activity (escalations, acknowledgements, resolution) is copied to the timeline, and the
  first acknowledgement sets the incident's `acknowledgedAt`.
- Resolved incidents can't be paged; reopen them first.

## Incident rules

Admins set up rules in Settings to notify channels and page policies automatically.

- **Match**: severities, services and tag patterns. An empty list matches anything. Private
  incidents match only when the rule has **Include private incidents** on.
- **Actions**: page escalation policies, notify channels, and (on by default) post later state and
  severity changes to those channels.
- A rule fires **once per incident**, the first time the incident matches. That is when the incident
  is declared, or later when its severity, services, tags, privacy or state changes. Rules never
  fire for resolved incidents. Each firing, page and delivery is recorded on the timeline.
- At most 50 rules.

### Channel messages

Incident messages use the same channel providers as alerts (Slack, Discord, Teams, email, webhooks,
Telegram, SMS…). The title reads `[Opsvorn] INC-42 declared: <title>`. Other headlines are
`is now SEV-1` and `was updated` (a rule that starts matching later), and `resolved`, `reopened`,
`is stable`, `is active again`, `escalated to SEV-1` and `downgraded to SEV-3` (state and severity
changes). Fields: severity, state, commander, services and customer impact, with a link to the
incident. Webhooks receive `event: "incident"`, a `state` (`triggered`, `acknowledged` while stable,
`resolved`), `dedupKey: "incident:<id>"`, the fields and a `data.incident` object.

PagerDuty, Opsgenie and Twilio voice channels keep per-alert state or call a phone, so they can't
receive incident messages. Page them through an escalation policy instead. Disabled channels are
skipped. Both cases are recorded on the timeline.

## Postmortems

The Postmortem tab generates a markdown draft from the incident:

- a header table: severity, state, commander, roles, services, tags, and the detection, declaration,
  first acknowledgement, stabilization and resolution times, with durations;
- summary and customer impact (with the impact window);
- the timeline: starred entries, or every entry when none are starred;
- the root cause;
- action items: follow-ups, or every task when there are no follow-ups;
- lessons learned: what went well, what went wrong, where we got lucky.

The draft is a snapshot: edit it in the markdown editor (with preview, ⌘/Ctrl + Enter to save) and
move it through **draft → in review → published**. Regenerating replaces the content (the API asks
for `overwrite: true`, the UI asks for confirmation) and sets the status back to draft. Copy it, or
export it as `INC-42-postmortem.md`. If nobody wrote one yet, the export returns a fresh draft
without saving it. If someone else saves while you edit, the editor warns you and offers to load
their version.

## Analytics

`/incidents/analytics` covers incidents declared in the range (90 days by default, up to two years)
that you can see, optionally filtered by service and severity:

| Metric | Definition |
| --- | --- |
| MTTD (time to detect) | detected → declared |
| MTTA (time to acknowledge) | detected → first acknowledgement (negative values count as 0) |
| MTTR (time to resolve) | declared → resolved |

Each comes as count, mean, median and p90. There are also counts by state and severity, the
customer-impacting count, incidents per week (weeks start Monday 00:00 UTC, split by severity),
counts and MTTR by severity and by service (top 10), the five longest incidents, and follow-up
progress (open, done, overdue). Incidents that were never paged or linked to an acknowledged alert
have no acknowledgement and are left out of MTTA.

## API reference

All endpoints are under `/api/v1`. Reads need the **viewer** role and writes **responder**. Settings
changes and deleting an incident need **admin**. Every write is recorded in the audit log. `:id`
accepts a uuid, `INC-42` or `42`; an incident you can't see returns 404. Timestamps are ISO strings
(epoch milliseconds are accepted too); durations are milliseconds.

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/incidents` | viewer | List (filters below) |
| GET | `/incidents/counts` | viewer | `{ total, byState, bySeverity }` for the same filters |
| GET | `/incidents/analytics?from&to&serviceId&severity` | viewer | [Analytics](#analytics) |
| GET | `/incidents/follow-ups?status&assigneeId&all&limit` | viewer | Tasks across incidents: `status=open\|done\|all`, `assigneeId=me` for yours, `all=1` for every task rather than only follow-ups |
| GET | `/incidents/settings` | viewer | `{ roles, rules }` |
| PUT | `/incidents/settings/roles` | admin | `{ roles: [{ name, description, key? }] }`: replaces the custom roles |
| POST | `/incidents/settings/rules` | admin | Create a rule |
| PATCH / DELETE | `/incidents/settings/rules/:ruleId` | admin | Update or delete a rule |
| POST | `/incidents` | responder | Declare |
| GET | `/incidents/:id` | viewer | Detail |
| PATCH | `/incidents/:id` | responder | Change any field, the state or the publication |
| DELETE | `/incidents/:id` | admin | Delete (closes open pages first) |
| POST | `/incidents/:id/updates` | responder | `{ status, message }`: status update |
| GET | `/incidents/:id/timeline?types&group&starred` | viewer | Timeline, oldest first |
| POST | `/incidents/:id/timeline` | responder | Note `{ body, at?, starred? }` or link `{ type: "link", url, title?, kind?, body? }` |
| PATCH / DELETE | `/incidents/:id/timeline/:entryId` | responder | Edit (author) or delete (author or admin) a note or link |
| POST | `/incidents/:id/timeline/:entryId/star` | responder | `{ starred }` |
| GET / POST | `/incidents/:id/tasks` | viewer / responder | List or create `{ title, description?, followUp?, assigneeId?, dueAt?, done? }` |
| PATCH / DELETE | `/incidents/:id/tasks/:taskId` | responder | Update or delete a task |
| GET / POST | `/incidents/:id/responders` | viewer / responder | List or page `{ policyIds, userIds, message? }` → `{ paged, alreadyPaged, responders }` |
| POST | `/incidents/:id/responders/:rid/repage` | responder | Page again |
| POST | `/incidents/:id/responders/:rid/release` | responder | Close the page |
| POST | `/incidents/:id/alerts` | responder | `{ alertId }`: link an alert |
| DELETE | `/incidents/:id/alerts/:alertId` | responder | Unlink it |
| POST | `/incidents/:id/monitors` | responder | `{ monitorId }`: link a monitor |
| DELETE | `/incidents/:id/monitors/:monitorId` | responder | Unlink it |
| GET | `/incidents/:id/postmortem` | viewer | `{ exists, content, status, generatedAt, updatedAt, updatedBy }` |
| POST | `/incidents/:id/postmortem/generate` | responder | `{ overwrite? }`: 409 if content exists and `overwrite` is false |
| PUT | `/incidents/:id/postmortem` | responder | `{ content?, status? }` |
| GET | `/incidents/:id/postmortem/export` | viewer | `text/markdown` attachment |

### `GET /incidents`

| Parameter | Meaning |
| --- | --- |
| `state`, `severity` | Comma lists (`state=active,stable`, `severity=SEV-1,SEV-2`) |
| `status` | `open` (not resolved) or `resolved`, as in the original API |
| `serviceId`, `commanderId` (`me` for yourself), `statusPageId`, `alertId`, `monitorId` | Exact matches |
| `tag` | Tag pattern: `key:value`, `key` or `key:*` |
| `customerImpact` | `true` or `false` |
| `q` | Text in the title or public title, or an incident number |
| `from`, `to` | Declared in this range |
| `sort` | `default` (open first, most severe first, then newest), `newest`, `oldest`, `severity`, `updated` |
| `limit`, `offset` | 50 by default, 500 at most |

In `/incidents/counts`, `total` applies every filter, `byState` every filter except the state and
`bySeverity` every filter except the severity. That way each filter chip can show what picking it
would give.

### `POST /incidents`

```json
{
  "title": "Card payments failing",
  "severity": "SEV-1",
  "summary": "Checkout returns 502 for card payments.",
  "customerImpact": true,
  "impactScope": "Customers can't pay by card.",
  "serviceIds": ["<service id>"],
  "tags": ["team:payments", "region:eu"],
  "commanderId": "<user id>",
  "roles": { "communications_lead": "<user id>" },
  "fromAlertId": 142,
  "monitorIds": ["<monitor id>"],
  "private": false,
  "statusPageId": "<status page id>",
  "componentIds": ["<component id>"],
  "impact": "major",
  "publicTitle": "Card payments are failing",
  "message": "We are investigating failed card payments.",
  "page": { "policyIds": ["<policy id>"], "userIds": [], "message": "Join #inc-payments" },
  "notifyChannelIds": ["<channel id>"]
}
```

Every field is optional except `title`, which is required unless `fromAlertId`/`alertIds` or
`fromMonitorId`/`monitorIds` provide one. `state`, `status` and `detectedAt` can be set too, for
example to record an incident that is already over. The original API's `alertId` field still works.
The response is the incident detail.

`PATCH /incidents/:id` takes the same incident fields, plus `rootCause`, `impactEndedAt` and
`publicMessage` (posted as the public update that goes with the change). Each change is written to
the timeline. A role set to `null` is unassigned.

### Rules

```json
{
  "name": "SEV-1s page the incident commanders",
  "enabled": true,
  "match": { "severities": ["SEV-1"], "serviceIds": [], "tags": ["team:*"], "includePrivate": false },
  "actions": { "pagePolicyIds": ["<policy id>"], "channelIds": ["<channel id>"], "notifyStateChanges": true }
}
```

A rule needs at least one channel or policy.

## Realtime

Every change publishes `{ type: "incident", incidentId, status, at }` on the event bus. The web UI
receives it from `/api/v1/stream` and refreshes the incident queries, the status pages and the
Overview. Status pages clear their public cache when it arrives.

## Web UI

| Route | Page |
| --- | --- |
| `/incidents` | List with tabs (open, active, stable, resolved, all), counts, filters (severity, service, commander, tag, status page, customer impact), search and sorting. `?declare=1` opens the declare dialog. |
| `/incidents/INC-42` | The incident: header with severity, state and status menus, then the Overview, Timeline, Tasks, Responders and Postmortem tabs (`?tab=`). |
| `/incidents/follow-ups` | Follow-ups across incidents (`?status=open\|done\|all`, `?mine=1`, `?all=1`) |
| `/incidents/analytics` | Analytics (`?range=`, `?service=`, `?severity=`) |
| `/incidents/settings` | Incident rules, roles and the severity guide |

List filters live in the URL, so filtered views can be shared, for example
`?tab=all&severity=SEV-1,SEV-2&commander=me&tag=team:payments&impact=1&sort=newest`. The other
parameters are `serviceId` and `q`. Old links with `?id=<uuid>` redirect to the incident.

The sidebar shows the number of open incidents: red while any is active, amber when all are stable.
Other pages use these components:

| Component | Used by |
| --- | --- |
| `DeclareModal` (`pages/incidents/DeclareModal.tsx`) | Alerts, monitors, services, status pages. Props: `fromAlertId`, `fromMonitorId`, `sourceLabel`, `defaultTitle`, `defaultSeverity`, `defaultServiceIds`, `defaultStatusPageId`, `onDeclared`. |
| `RelatedIncidents`, `IncidentRows`, `declareMenuItem` (`Related.tsx`) | Alert, monitor and service pages, the Overview |
| `IncidentsNavBadge` (`NavBadge.tsx`) | The sidebar |

## Data model

New columns on `incidents`: `number` (serial, unique), `severity`, `state`, `public_title`,
`summary`, `root_cause`, `customer_impact`, `impact_scope`, `impact_started_at`, `impact_ended_at`,
`service_ids`, `tags`, `commander_id`, `roles`, `detected_at`, `acknowledged_at`, `stabilized_at`
and `private`. `created_at` is the declaration time.

| Table | Holds |
| --- | --- |
| `incident_updates` | Status updates (existing table) |
| `incident_timeline` | Timeline entries. `key` is unique per incident and makes system entries idempotent (`declared`, `rule:<id>`, `alertlog:<id>`…). |
| `incident_tasks` | Tasks and follow-ups |
| `incident_alerts`, `incident_monitors` | Linked alerts and monitors |
| `incident_responders` | Pages: a policy or a user, and the alert that carries the page |
| `incident_postmortems` | One postmortem per incident: markdown content and status |

Custom roles and rules are stored in `settings` (`incident_roles`, `incident_rules`). Incidents
created before incident management are brought up to date at startup: their state comes from their
status, and their declaration, linked alert and updates are added to the timeline.

## Dev data

```sh
PORT=3999 pnpm --filter @opsvorn/server exec tsx scripts/dev-incidents.ts
```

This starts Opsvorn on an in-memory database with 90 days of realistic incident history. It is
written through the real API and engine on a virtual clock. It includes a team of nine, rotations,
escalation policies, seven services, monitors against a small fake shop whose card payments are
failing right now, a public status page (`/status/acme`), custom roles and rules, 26 resolved
incidents with pages, timelines, tasks and postmortems, and three open ones: a stable SEV-3, a
private SEV-4 and a live SEV-1 (INC-29). Sign in as `dev@example.com` (the owner, commander of
INC-29) or `<name>@example.com` (`liam` is an admin, `noah` a viewer, the others responders).
Every password is `opsvorn-dev-pass`.

The open incidents also have real telemetry behind them: eight hours of metrics and logs, kept up
to date while the script runs, for card authorizations by processor (INC-29's pinned chart), the
search indexer's lag and errors (INC-27) and failed sign-ins (INC-28). The script answers APM
(spans) queries through the telemetry query seam with synthetic numbers that include the payments
outage, but it stores no spans, so trace links on older incidents open an empty service page.

## Limits

| Limit | Value |
| --- | --- |
| Title, public title | 300 characters |
| Summary, root cause | 50,000 characters |
| Notes | 20,000 characters |
| Status updates | 10,000 characters |
| Postmortem | 200,000 characters |
| Tags | 50 per incident, 100 characters each |
| Services | 50 per incident |
| Linked alerts, monitors at declaration | 100 each |
| Paging at once | 10 policies, 25 people |
| Channels per declaration or rule | 20 |
| Custom roles | 20 |
| Rules | 50 |
| List page | 50 by default, 500 max |
| Follow-ups list | 200 by default, 500 max |
| Analytics range | 90 days by default, two years max |

## Known limitations

- **PagerDuty, Opsgenie and voice channels** don't receive incident messages; page them through an
  escalation policy.
- **No notification when a task is assigned**; assignees see their tasks on the Follow-ups page.
- **Postmortems have no edit lock.** The editor warns when someone else saved, but two people can
  still overwrite each other.
- **Linked alerts are not resolved with the incident**, by design. Pages are.
- **The postmortem is a snapshot**; regenerate it to pick up later changes (this replaces edits).
- **MTTA needs an acknowledgement.** Incidents declared by hand without a page or a linked
  acknowledged alert have none.
- **The "Incident paging" services** that carry pages show up in the services list.
- **Pinned links are plain URLs.** A dashboard, logs or trace link keeps whatever time range its URL
  had when it was pinned.
- **The Overview's open incident count** includes private incidents (not their details).
