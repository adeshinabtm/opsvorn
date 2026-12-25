# Cases

Case management tracks work that outlives an alert or an incident: a certificate to renew, a noisy
alert to tune, a security finding to fix, a customer escalation to answer. Cases live in
**projects** (OPS, SEC, SUP...) with their own **statuses**, **SLA** targets per priority and
**automation rules** that open, route and close cases on their own. A case links to the alerts,
incidents, monitors, services, signals and findings it is about. Responders comment, @mention each
other, attach files and watch cases. Saved views, a board, CSV export and analytics (time to
resolve, SLA attainment, load per assignee) sit on top.

The same module connects Opsvorn to the tools teams already use. Cases and incidents sync both ways
with **Jira** issues and **ServiceNow** incidents (status, priority and comments). Declaring an
incident can open a **Slack channel** (with the `/opsvorn` command and 📌 to copy messages into the
timeline), post **Microsoft Teams** cards and open a **video bridge**.

| Piece | Where |
| --- | --- |
| Statuses, priorities, SLA math, rule matching, connection fields, ticket mappings (shared with the web UI as `@shared/cases`) | `apps/server/src/shared/cases.ts` |
| Lookups, keys, serializers, background work tracking | `apps/server/src/cases/core.ts` |
| Creating and updating cases, projects, comments, links, watchers, attachments | `cases/store.ts` |
| List, CSV, facets, analytics | `cases/query.ts` |
| Saved views and templates | `cases/views.ts` |
| Automation rules and the alert, incident and link listeners | `cases/rules.ts` |
| SLA breach sweep | `cases/sla.ts` |
| Ticket sync (shared by both trackers) | `cases/tickets.ts`, `cases/jira.ts`, `cases/servicenow.ts` |
| Slack channels, `/opsvorn`, events; Teams cards and video bridges | `cases/slack.ts`, `cases/chat.ts` |
| Incident collaboration (declare hooks, timeline mirroring, incident tickets) | `cases/incidents.ts` |
| Connections (sealed secrets, webhook tokens, tests) | `cases/connections.ts`, `cases/http.ts` |
| Background loops and bus wiring | `cases/runtime.ts` |
| HTTP API (`/api/v1/cases/*`, `/api/v1/case-*`) and inbound webhooks | `apps/server/src/api/cases.ts` |
| Tables | `apps/server/src/db/schema.ts` (see [Data model](#data-model)) |
| Web UI (`/cases/*` and the incident collaboration card) | `apps/web/src/pages/cases/` |
| Tests | `apps/server/test/cases.test.ts`, `test/cases-integrations.test.ts` |
| Demo data and dev script | `apps/server/scripts/demo-cases.ts`, `scripts/dev-cases.ts` |

## Concepts

### Projects

A project groups cases under a **key** of 2 to 10 capital letters or digits starting with a letter
(`OPS`). Cases are numbered per project: `OPS-12`. Anywhere a case is referenced, `OPS-12`,
`ops-12` and the case's uuid all work; projects accept their key or uuid.

A project has a default assignee and team for new cases, the notification channels (set up under
**Channels**) that get its SLA breach notices, its statuses, SLA targets, rules and [ticket
sync](#ticket-sync) settings. Only admins create and change projects.
A project that has cases can't be deleted; archive it instead. Archived projects keep their cases
(hidden from lists unless asked for) and accept no new ones.

### Statuses

Every status belongs to one of three **categories**, which drive the SLA clocks, the board and
analytics:

| Category | Label | Meaning |
| --- | --- | --- |
| `open` | To do | Nobody has started; the response SLA runs |
| `active` | In progress | Someone is on it |
| `done` | Done | Closed; stops the resolution SLA |

Every project starts with `open` (Open), `in_progress` (In progress) and `closed` (Closed). They can
be renamed and recolored but not removed. Projects can add their own (up to 20 in all), for example
"Waiting on customer" (active) or "Won't fix" (done). Colors are slate, sky, violet, amber, orange,
rose and emerald. A status that cases still use can't be removed.

Moving a case into the done category records `closedAt` ("closed the case"), and moving it back out
clears it ("reopened the case").

### Priorities

| Priority | Label | From alert severity |
| --- | --- | --- |
| P1 | Critical | critical |
| P2 | High | high |
| P3 | Medium (default) | warning |
| P4 | Low | anything else |
| P5 | Info | - |

### SLAs

Each project sets a **response** and a **resolution** target per priority, from one minute to one
year, or none. The defaults:

| Priority | Respond within | Resolve within |
| --- | --- | --- |
| P1 | 15 minutes | 4 hours |
| P2 | 1 hour | 24 hours |
| P3 | 4 hours | 3 days |
| P4 | 24 hours | 14 days |
| P5 | - | - |

Both clocks start when the case is created and use its current priority, so raising the priority
tightens them. The **response** clock stops the first time the case leaves a to-do status or gets a
comment from anyone but the person who opened it (comments synced from Jira or ServiceNow count;
comments added by rules don't). Closing a case also counts as a response. The **resolution** clock
stops when the case is closed.

| State | Meaning |
| --- | --- |
| `none` | No target for this priority |
| `running` | Ticking, more than 25% of the target left |
| `at_risk` | Ticking, less than 25% left |
| `breached` | Ticking, past the target |
| `met` | Stopped in time |
| `missed` | Stopped late |

A case's overall SLA state is the more urgent of the two. A background sweep (every minute, on the
leader) finds open cases in active projects that just breached a target. Each breach is recorded
once per case and clock, announced on the project's notification channels and fires the project's
`sla_breached` rules.

### Sources and links

The **source** says how a case started: `manual`, `alert`, `signal`, `finding`, `incident`, `rule`,
`api`, `jira`, `servicenow` or `slack`. Cases created with an API key default to `api`.

- **From an alert**, the case takes the alert's summary, details and priority (from its severity)
  and links the alert, its service and its monitor.
- **From an incident**, the title is "Follow up on INC-42: title" (just "Follow up on INC-42" for a
  private incident) and the incident is linked.
- **From a security signal or finding**, the case links it.

**Links** connect a case to `alert` (by number), `incident` (uuid, `INC-42` or `42`), `monitor`,
`service`, `signal`, `finding`, `notebook`, another `case` and plain `url`s. A case links to each
thing once. Private incidents show only their number to people who can't see them.

### Comments, mentions and watchers

Comments are Markdown, up to 20,000 characters. Their author or an admin can edit or delete them.
`@ada@example.com`, `@ada` (the part before the @) and `@AdaLovelace` (the name without spaces)
mention a person, who gets an email through their enabled email contact methods.

The person who opened the case, its assignee, everyone who comments and anyone added by hand or by a
rule **watch** it. Viewers can watch cases too. Watching feeds the "Watching" filter; it sends no
notifications of its own.

Every change is recorded in the case's **activity** stream (status, priority, assignee, labels,
links, tickets, rules, SLA breaches...), shown with comments on the case page.

### Attachments

Files up to 5 MB, stored in the database. Downloads are sent with `X-Content-Type-Options: nosniff`
and a sandboxing Content-Security-Policy; only images (PNG, JPEG, GIF, WebP), plain text and PDF can
be shown inline (`?inline=1`).

### Automation rules

Each project has up to 50 rules, evaluated in order. A rule has a **trigger**, **conditions** (all
must hold; an empty condition matches anything) and **actions**.

| Trigger | When |
| --- | --- |
| `alert` | An alert fires. Opens a case in this project for each matching alert. While that case is open, the same alert firing again (same service and dedup key) is added to it instead of opening another. |
| `created` | A case is created in this project, by hand, through the API or by another rule |
| `labeled` | A case gets one of the condition's labels |
| `links_resolved` | Every alert and incident linked to an open case has resolved |
| `sla_breached` | The response or resolution target of an open case passes |

| Condition | Matches when |
| --- | --- |
| `priorities` | The case priority (for `alert`, the priority its severity maps to) is one of these |
| `serviceIds` | The alert's service, or any service linked to the case, is one of these |
| `labels` | The case has one of these labels (for `labeled`, one of the labels just added) |
| `text` | The alert summary, or the case title and description, contains this text (case-insensitive) |
| `sources` | The case started from one of these sources |

Actions set the `priority`, `assigneeId` (`null` unassigns), `team` and `status`, add labels
(`addLabels`) and watchers (`watcherIds`), post a `comment` (shown as written by the rule) and send a
message to notification channels (`notifyChannelIds`). Changes made by rules don't trigger rules
again, so a rule that adds a label doesn't fire `labeled` rules. Each rule counts how often it fired
and when it last did; a rule that fails records the error in the case's activity.

### Saved views and templates

A **saved view** stores list or board filters (search, project, statuses, categories, priorities,
assignees, teams, labels, SLA breached or at risk, sources, watching, sort) and a layout. Views are
personal unless shared; only their owner or an admin can change a shared view.

A **template** pre-fills new cases: title, description, priority, labels, team and assignee. A
template belongs to one project or to all of them. `POST /cases` accepts `templateId`; fields in the
request override the template and labels are merged.

### Analytics

`/cases/analytics` covers the last 7 to 365 days (30 by default), for one project or all of them:
open, in progress and closed counts, cases created and closed per week, time to resolve (median and
by priority, by project and as a project × priority matrix), SLA met and missed for both clocks,
open breaches, load per assignee, and the top labels and sources.

## Ticket sync

Cases and incidents sync both ways with **Jira** (Cloud or Data Center) and **ServiceNow**. A ticket
link pairs a case or an incident with one issue per connection.

**Outbound**, Opsvorn creates the ticket and then pushes status, priority and title changes (Jira
summary `[OPS-12] title`, ServiceNow `short_description`) and comments as `[Opsvorn] Ada Lovelace:
text` (a Jira comment or ServiceNow work note). **Inbound**, a webhook from the tracker updates the
case status and adds the tracker's comments to the case. Opsvorn keeps the `[Opsvorn]` prefix for
compatibility. Comments with that prefix or from the integration's own account aren't copied back. Every two minutes the leader also
refreshes up to 50 linked tickets, the least recently synced first, in case a webhook was missed.

### Per-project settings

The project's **Ticket sync** tab picks a connection and:

| Setting | Meaning |
| --- | --- |
| Auto-create | Open a ticket for every new case at this priority or higher (or never) |
| Project key, issue type / assignment group | Override the connection's defaults |
| Status map | Opsvorn status → Jira status name or ServiceNow state |
| Remote status map | Jira status or ServiceNow state → Opsvorn status |
| Priority map | Opsvorn priority → Jira priority or ServiceNow urgency and impact |
| Sync comments | Copy comments in both directions |
| Extra fields | JSON merged into every new ticket (custom fields, components; 10 KB max) |

Defaults when a map is empty:

| | Jira | ServiceNow |
| --- | --- | --- |
| Open | To Do | 1 (New) |
| In progress | In Progress | 2 (In Progress) |
| Closed | Done | 6 (Resolved) |
| Back from the tracker | To Do, Backlog → open; In Progress, In Review → in progress; Done → closed; anything else by its status category | 1 → open; 2, 3 → in progress; 6, 7, 8 → closed (names work too) |
| Priority | P1 Highest, P2 High, P3 Medium, P4 Low, P5 Lowest | Urgency/impact P1 1/1, P2 1/2, P3 2/2, P4 3/2, P5 3/3 |

Jira changes status through transitions; when no transition leads to the mapped status, the ticket
shows the error. Changes that came from the tracker are never pushed back to it.

### Jira

1. In Jira, create an API token for the integration account (Cloud), or a personal access token
   (Data Center).
2. In Opsvorn, **Cases → Settings → Connections → Add → Jira**: the site URL, **Email + API token**
   (Cloud, REST API v3) or **Personal access token** (Data Center, REST API v2), the project for
   incident tickets and the issue type. **Test** signs in ("Signed in to Jira as ...").
3. Copy the connection's webhook URL (`https://opsvorn.example.com/cases/hooks/jira/<token>`) into a
   Jira webhook (**Settings → System → WebHooks**) for the events *Issue updated*, *Issue deleted*
   and *Comment created*, optionally narrowed with JQL such as `project = OPS`. Where Jira offers a
   webhook secret, set the same one on the connection to have Opsvorn check the `X-Hub-Signature`
   HMAC.

### ServiceNow

1. Create an integration user with the `itil` role (it creates and updates incidents).
2. In Opsvorn, add a **ServiceNow** connection: instance URL, user name and password, assignment group,
   category and the close code to use when a case closes ("Solution provided"). **Test** checks the
   login ("Connected to acme.service-now.com as opsvorn.integration").
3. To get updates back, add an **after update** business rule on the Incident table (condition:
   *State changes*, *Additional comments changes* or *Work notes changes*) that posts to the
   connection's webhook URL. Opsvorn checks the `X-Opsvorn-Token` header against the connection's
   webhook secret, when one is set:

```js
(function executeRule(current, previous) {
  var r = new sn_ws.RESTMessageV2();
  r.setEndpoint('https://opsvorn.example.com/cases/hooks/servicenow/<token>');
  r.setHttpMethod('post');
  r.setRequestHeader('Content-Type', 'application/json');
  r.setRequestHeader('X-Opsvorn-Token', '<webhook secret>');
  r.setRequestBody(JSON.stringify({
    sys_id: current.getUniqueValue(),
    number: current.getValue('number'),
    state: current.getValue('state'),
    updated_by: current.getValue('sys_updated_by'),
    comments: current.comments.changes() ? current.comments.getJournalEntry(1) : '',
    work_notes: current.work_notes.changes() ? current.work_notes.getJournalEntry(1) : ''
  }));
  r.executeAsync();
})(current, previous);
```

The journal header (`2026-12-15 10:04:12 - Beth Analyst (Additional comments)`) gives the comment's
author.

### Incident tickets

An incident can have a Jira or ServiceNow ticket too: from its collaboration card, or automatically
from a severity set on the connection ("Create tickets for incidents"). The ticket gets the
incident's state, severity, role and status update changes as one comment per batch (`[Opsvorn]
INC-42 update` followed by a line per change). Resolving the incident closes it: a Jira transition
to Done, or ServiceNow state 6 with the close code and the root cause or summary as close notes.
Status changes and comments made in the tracker are added to the incident timeline as notes.

## Incident collaboration

When an incident is declared, Opsvorn opens its **video bridge** first, so the pages that go out
include the link. Then, in the background, it creates the **Slack channel**, posts the **Teams
card** and opens **tickets**, each for incidents at or above the severity set on its connection
(off, any, or "SEV-2 and worse"). Responders can add any of them later from the incident's Overview,
where the collaboration card also lists the cases linked to the incident and creates follow-up cases.

From then on Opsvorn mirrors the incident's **state, severity, role and status update** timeline
entries to each of them. Each keeps its own position in the timeline, so a failed post is retried
with the next change.

### Slack

1. In **Cases → Settings → Connections**, add a **Slack** connection and open **Show the Slack app
   manifest**. Paste it at [api.slack.com/apps](https://api.slack.com/apps) → *Create New App* →
   *From a manifest*. It sets up the `/opsvorn` command, the event subscription for `pin_added` and
   `reaction_added`, and these bot scopes: `channels:history`, `channels:manage`, `channels:read`,
   `chat:write`, `commands`, `groups:history`, `groups:read`, `groups:write`, `pins:read`,
   `pins:write`, `reactions:read`, `users:read`, `users:read.email`.
2. Install the app, then paste its **Bot User OAuth Token** (`xoxb-...`) and **Signing Secret**
   into the connection. **Test** shows the workspace and bot.
3. Choose when to open channels (default SEV-3 and worse), the channel prefix (`inc`), an
   announcement channel, people to always invite, and whether to archive the channel when the
   incident resolves.

The channel is called `#inc-42-checkout-errors`; it is private for private incidents. Opsvorn invites
the commander, the other role holders and the responders (matched by email), sets the topic
(`INC-42 · SEV-1 · Checkout errors`), pins a brief with links to the incident and its bridge, and
announces the channel (not for private incidents).

In the channel, react with 📌 or pin a message to copy it into the incident timeline. The
`/opsvorn` command works in incident channels and, with the incident first, anywhere else
(`/opsvorn status INC-42 stable`):

| Command | Does |
| --- | --- |
| `/opsvorn declare <title> [sev1-5]` | Declares an incident (SEV-3 unless given) with you as commander, and opens its channel |
| `/opsvorn status <active\|stable\|resolved\|investigating\|identified\|monitoring> [message]` | Changes the state, with an optional status update |
| `/opsvorn sev <1-5>` | Changes the severity |
| `/opsvorn role <commander\|role> @person` | Assigns a role |
| `/opsvorn note <text>` | Adds a timeline note |
| `/opsvorn resolve [message]` | Resolves the incident |
| `/opsvorn help` | Lists the commands |

Slack users act as the Opsvorn user with the same email; without one they act under their Slack name,
which private incidents don't accept. Opsvorn replies
within Slack's three seconds and finishes slower work through the command's response URL.

### Microsoft Teams

In the Teams channel, add the **Workflows** template *Post to a channel when a webhook request is
received* and paste its URL into a **Teams** connection. Opsvorn posts an Adaptive Card when an
incident starts (by default for any severity) and one per batch of changes afterwards.

### Video bridges

A **bridge** connection (Zoom, Google Meet, Teams, Jitsi, Webex or a static bridge) builds the
meeting link from a template: `https://meet.jit.si/acme-{{key}}-{{slug}}` gives each incident its own
Jitsi room. Placeholders are `{{key}}` (INC-42), `{{number}}`, `{{slug}}`, `{{id}}` and
`{{severity}}`; a link without placeholders is a standing bridge. An optional dial-in is shown next
to the link. Bridges open automatically for SEV-2 and worse by default.

### Connections

Only admins see and change connections. Passwords, tokens and secrets are sealed in the database and
never returned; the API reports which are set. **Test** checks a connection and records its status
and identity. Each Jira and ServiceNow connection has its own webhook URL with an unguessable token;
**Rotate** issues a new one and the old URL stops working at once. Responders get a short list of
connections (`/case-connections/options`) to pick from.

## API reference

All endpoints are under `/api/v1` and take a session cookie or an `Authorization: Bearer vgl_...` API
key. Reads need the **viewer** role and writes **responder**. Projects, rules, connections and
deleting cases need **admin**. Every write is recorded in the audit log. `:ref` is a case key
(`OPS-12`) or uuid; project `:id` is a key or uuid. Timestamps are ISO strings (epoch milliseconds
and `YYYY-MM-DD` are accepted too).

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/cases` | viewer | List: `{ items, total }` (filters below) |
| GET | `/cases/export.csv` | viewer | The same list as CSV (up to 10,000 rows) |
| GET | `/cases/facets` | viewer | Labels in use (with counts) and teams |
| GET | `/cases/analytics?days&projectId` | viewer | [Analytics](#analytics) |
| POST | `/cases` | responder | Create (`projectId`, `title`, `description`, `status`, `priority`, `assigneeId`, `team`, `labels`, `dueAt`, `source`, `links`, `templateId`, `watcherIds`) |
| POST | `/cases/bulk` | responder | `{ ids, patch }` or `{ ids, delete: true }` (admin) for up to 200 cases: `{ updated, failed }` |
| GET | `/cases/:ref` | viewer | Case with SLA clocks, links, comments, activity, watchers, attachments and tickets |
| PATCH | `/cases/:ref` | responder | Change fields; also `addLabels`, `removeLabels` |
| DELETE | `/cases/:ref` | admin | Delete |
| POST | `/cases/:ref/comments` | responder | `{ body }` |
| PATCH, DELETE | `/cases/:ref/comments/:commentId` | responder | Edit or delete (author or admin) |
| POST | `/cases/:ref/links` | responder | `{ kind, ref, title?, url? }` |
| DELETE | `/cases/:ref/links/:linkId` | responder | Remove a link |
| POST, DELETE | `/cases/:ref/watch` | viewer | Watch or stop watching |
| POST | `/cases/:ref/watchers` | responder | `{ userIds }` |
| DELETE | `/cases/:ref/watchers/:userId` | responder | Remove a watcher |
| POST | `/cases/:ref/attachments` | responder | `{ name, contentType?, data }` (base64) |
| GET | `/cases/:ref/attachments/:attachmentId` | viewer | Download (`?inline=1` to view) |
| DELETE | `/cases/:ref/attachments/:attachmentId` | responder | Delete |
| POST | `/cases/:ref/tickets` | responder | `{ connectionId?, externalKey? }`: open a ticket (the project's sync connection by default) or link an existing one |
| POST | `/cases/:ref/tickets/:ticketId/refresh` | responder | Pull the ticket's status and comments now |
| DELETE | `/cases/:ref/tickets/:ticketId` | responder | Unlink (the ticket stays in the tracker) |
| GET | `/case-projects?archived=1` | viewer | Projects (with archived ones) |
| POST | `/case-projects` | admin | Create (`key`, `name`, ...) |
| GET, PATCH, DELETE | `/case-projects/:id` | viewer, admin | Read, change (statuses, SLAs, sync...), delete |
| POST | `/case-projects/:id/rules` | admin | Add a rule |
| PATCH, DELETE | `/case-projects/:id/rules/:ruleId` | admin | Change or delete a rule |
| POST | `/case-projects/:id/rules/reorder` | admin | `{ ids }` with every rule once |
| GET, POST | `/case-views` | viewer | Your views and shared ones; save one |
| PATCH, DELETE | `/case-views/:id` | viewer | Owner, or an admin for shared views |
| GET | `/case-templates?projectId` | viewer | Templates |
| POST | `/case-templates` | responder | Create |
| PATCH, DELETE | `/case-templates/:id` | responder | Change or delete |
| GET | `/case-connections/options` | viewer | Connection names and kinds, for pickers |
| GET, POST | `/case-connections` | admin | List; add (`kind`, `name`, `config`, `secrets`) |
| PATCH, DELETE | `/case-connections/:id` | admin | Change or delete |
| POST | `/case-connections/:id/test` | admin | Check the connection |
| POST | `/case-connections/:id/rotate-hook` | admin | New webhook URL |
| GET | `/incidents/:id/integrations` | viewer | The incident's channel, bridge, cards, tickets and cases |
| POST | `/incidents/:id/integrations` | responder | `{ kind: slack \| teams \| bridge \| ticket, connectionId?, externalKey? }` |
| POST | `/incidents/:id/integrations/:linkId/refresh` | responder | Pull a ticket's status and comments now |
| DELETE | `/incidents/:id/integrations/:linkId` | responder | Unlink |

**List filters** (`/cases`, `/cases/export.csv`): `project` (key or id), `status`, `category`
(`open`, `active`, `done`), `priority`, `assignee` (a user id, `me` or `none`), `team`, `label`,
`source` (comma-separated lists), `sla` (`breached` or `at_risk`), `watching=1`, `q` (title and
description, or a case key), `sort` (`updated`, `created`, `priority`, `sla`, `due`), `limit` (50
by default, 500 max) and `offset`. Archived projects are left out unless filtered on.

```sh
OPSVORN=https://opsvorn.example.com/api/v1
AUTH='Authorization: Bearer vgl_...'

# Open OPS cases that breached an SLA, most urgent first
curl -H "$AUTH" "$OPSVORN/cases?project=OPS&category=open,active&sla=breached&sort=sla"

# Open a case for alert 1834 (title, priority and links come from the alert)
curl -H "$AUTH" -H 'content-type: application/json' \
  -d '{"projectId":"OPS","source":{"kind":"alert","ref":"1834"},"labels":["tls"]}' "$OPSVORN/cases"

# Take it, move it along and say so
curl -X PATCH -H "$AUTH" -H 'content-type: application/json' \
  -d '{"assigneeId":"<your user id>","status":"in_progress","addLabels":["customer-facing"]}' "$OPSVORN/cases/OPS-12"
curl -H "$AUTH" -H 'content-type: application/json' \
  -d '{"body":"Renewal ordered. @grace can you review the load balancer change?"}' "$OPSVORN/cases/OPS-12/comments"

# Open a Jira issue for it, or link one that already exists
curl -H "$AUTH" -H 'content-type: application/json' -d '{}' "$OPSVORN/cases/OPS-12/tickets"
curl -H "$AUTH" -H 'content-type: application/json' \
  -d '{"connectionId":"<jira connection id>","externalKey":"OPS-1188"}' "$OPSVORN/cases/OPS-12/tickets"

# Everything in breach, for a spreadsheet
curl -H "$AUTH" -o breached.csv "$OPSVORN/cases/export.csv?sla=breached"
```

### Inbound webhooks

These live at the root of the site, not under `/api/v1`. They take no session or API key; each
request is checked against its connection instead. Bodies are limited to 1 MB.

| Method | Path | Checked by |
| --- | --- | --- |
| POST | `/cases/hooks/jira/<token>` | The URL token and, with a secret, `X-Hub-Signature` (`sha256=` HMAC of the body) |
| POST | `/cases/hooks/servicenow/<token>` | The URL token and, with a secret, `X-Opsvorn-Token` |
| POST | `/integrations/slack/commands` | Slack's request signature (`X-Slack-Signature`, five-minute window) |
| POST | `/integrations/slack/events` | The same; answers Slack's URL verification |

The Jira and ServiceNow hooks answer `{ ok: true, matched }` with the number of cases and incidents
the event touched.

## Realtime

Case pages refresh by polling: lists and the board every minute, a case and an incident's
collaboration card every 30 seconds, and after every change you make.

## Web UI

- **`/cases`**: the list, with filters kept in the URL, saved views, bulk edits (status, priority,
  assignee, team, labels, delete), CSV export and **New case** (with templates).
- **`/cases/board`**: one column per status for a single project, or per category across projects.
  Drag cards (or use their menu) to change status. Done shows the 20 most recently updated.
- **`/cases/:ref`**: the case. The description, comments with @mentions, and activity in the middle;
  status, priority, assignee, team, labels, due date, SLA clocks, links, tickets, attachments and
  watchers at the side.
- **`/cases/analytics`**: [analytics](#analytics) with project and range pickers.
- **`/cases/settings`**: projects, templates and (admins) connections.
  **`/cases/settings/projects/:key`** edits a project in tabs: General, Statuses, SLAs, Automation
  and Ticket sync.
- **Alerts** get a **Create case** button, and the **incident Overview** gets the collaboration card
  (Slack channel, bridge, Teams, tickets and linked cases, with **Create case**).

## Data model

| Table | Holds |
| --- | --- |
| `case_projects` | Key, name, next case number, statuses, SLA policy, rules and sync settings (JSON), defaults, notification channels, archived |
| `cases` | Number, title, description, status, priority, assignee, team, labels, due date, source, `responded_at`, `closed_at`, breaches already announced |
| `case_links` | Linked alerts, incidents, monitors, services, signals, findings, notebooks, cases, URLs (one per kind and reference) |
| `case_comments` | Body, author, source (`opsvorn`, `rule`, `jira`, `servicenow`, `slack`), mentions, external id (unique per case) |
| `case_activity` | The activity stream, ordered by a sequence |
| `case_watchers` | Who watches what |
| `case_attachments` | Files (base64), name, type, size, uploader |
| `case_views`, `case_templates` | Saved views and templates |
| `case_connections` | Jira, ServiceNow, Slack, Teams and bridge settings; sealed secrets; webhook token; test status |
| `case_tickets` | A case's or incident's ticket: connection, external id and key, URL, remote status, comment cursor, last sync, error |
| `case_incident_links` | An incident's Slack channel, Teams cards and bridge: status (pending, active, archived, error), timeline cursor, details |

Deleting a case deletes its links, comments, activity, watchers, attachments and ticket links (not
the tickets in the tracker).

## Dev data

```sh
PORT=4023 pnpm --filter @opsvorn/server exec tsx scripts/dev-cases.ts
```

This starts Opsvorn on an in-memory database with a month of case history written through the real
engine: rules firing on alerts, SLA sweeps, ticket sync and Slack channels. It includes three
projects (**OPS** Operations, synced with Jira; **SEC** Security; **SUP** Support escalations,
synced with ServiceNow) with custom statuses, SLA policies, rules, saved views and templates, and 34
cases opened by rules, from alerts, incidents, security signals and findings, through the API and by
hand, some breached and some at risk. The Jira, ServiceNow, Slack and Teams connections talk to local
stand-ins whose pages (linked from the banner) show the issues, incidents, channels and cards Opsvorn
created. The live SEV-2 incident (INC-2) has its Slack channel, Jitsi bridge, Teams card and a Jira
issue.

Sign in as `dev@example.com` (Ada Lovelace, the owner), or `grace@`, `alan@` or
`katherine@example.com`. Every password is `opsvorn-dev-pass`. `pnpm demo` includes the same cases.

## Limits

| Limit | Value |
| --- | --- |
| Title | 300 characters |
| Description | 50,000 characters |
| Comment | 20,000 characters |
| Labels | 30 per case, 60 characters each (lowercase; spaces become dashes) |
| Links, watchers at creation | 50 each |
| Attachment | 5 MB |
| Statuses | 20 per project |
| Rules | 50 per project |
| Notification channels | 20 per project or rule |
| Bulk changes | 200 cases |
| List page | 50 by default, 500 max |
| CSV export | 10,000 rows |
| Analytics range | 7 to 365 days |
| SLA target | 1 minute to 1 year |
| Ticket sync extra fields | 10 KB |
| Webhook body | 1 MB |
| SLA sweep | 200 cases a minute |
| Ticket refresh | 50 tickets every two minutes |

## Known limitations

- **Watching sends no notifications.** Watchers see their cases under "Watching"; mentions,
  assignment rules and SLA breaches are what notify people.
- **SLAs don't pause** in waiting statuses such as "Waiting on customer".
- **Attachments live in the database** (base64), so keep them small.
- **One ticket per tracker connection** per case or incident.
- **Resolving a Jira issue linked to an incident** adds a timeline note; it doesn't resolve the
  incident.
- **Identical ServiceNow comments** on the same record are copied once.
- **A ServiceNow webhook without a secret** relies on the URL token alone.
- **Connection URLs may point at internal addresses** by default, for on-premises Jira or
  ServiceNow. Cloud metadata and link-local addresses are always refused; set
  `OPSVORN_OUTBOUND_PRIVATE=deny` to refuse private networks too, with exceptions in
  `OPSVORN_OUTBOUND_ALLOW`.
- **The Slack channel invites the people known when it opens**; responders added later join by
  themselves. A failed channel archive isn't retried.
- **No slash command for cases**: `/opsvorn` runs incidents.
- **Case pages poll** rather than stream changes.
- **Refreshing a ticket** whose tracker is down returns an error rather than a stale result.
