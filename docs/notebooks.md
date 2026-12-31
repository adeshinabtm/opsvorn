# Notebooks

A notebook is an investigation document. It mixes Markdown with **live telemetry cells**: graphs,
log streams, traces, deploys and other changes, monitors, SLOs, alerts and incidents. Several people
can work in one notebook at once. They see who else is there and which cell each person is editing,
and they talk in comment threads on cells. When the data matters, **snapshot** it: the results are
frozen into the notebook, so a postmortem keeps its graphs after the raw telemetry ages out.

You can start a notebook in one click from an alert or an incident, with the relevant data already
in it. You can also start from a template, share it as a read-only link, have it emailed every week
as a report, or export it as Markdown or JSON.

| Piece | Where |
| --- | --- |
| Model, API types, time ranges, the Markdown parser, outlines and version diffs (shared with the web UI as `@shared/notebooks`) | `apps/server/src/shared/notebooks.ts` |
| Storage, versions, lists, favorites and recently viewed | `apps/server/src/notebooks/store.ts` |
| Validation of notebooks and cells | `notebooks/validate.ts` |
| Resolving what a cell shows (telemetry queries, searches, monitors, SLOs, alerts, incidents) | `notebooks/resolve.ts` |
| Snapshots | `notebooks/snapshot.ts` |
| Built-in templates, notebooks from alerts and incidents, saved templates | `notebooks/templates.ts` |
| Comments and mentions | `notebooks/comments.ts` |
| Presence and cell locks | `notebooks/live.ts` |
| Share links | `notebooks/share.ts` |
| Server-rendered pages (shared links, report emails) and the Markdown export | `notebooks/html.ts`, `notebooks/markdown.ts` |
| Scheduled reports | `notebooks/report.ts` |
| Background loops | `notebooks/runtime.ts` |
| HTTP API (`/api/v1/notebooks/*`) and the shared page (`/shared/notebooks/:token`) | `apps/server/src/api/notebooks.ts` |
| Tables | `apps/server/src/db/schema.ts` (see [Data model](#data-model)) |
| Web UI (`/notebooks/*`) | `apps/web/src/pages/notebooks/` |
| Tests | `apps/server/test/notebooks*.test.ts` |
| Demo and dev data | `apps/server/scripts/demo-notebooks.ts`, `scripts/dev-notebooks.ts` |

## Concepts

### Notebooks

A notebook has a title, tags, an owner, a **time range**, **template variables** and an ordered list
of **cells**. It can be linked to a service, an alert and an incident. The links show as chips under
the title, and the notebook list can be filtered by each of them. A notebook marked as a **template**
appears in the template gallery and the Templates tab instead of the main list.

### Cells

| Cell | Shows | Options |
| --- | --- | --- |
| Text (`markdown`) | Markdown. Headings build the outline on the right. | `text` |
| Timeseries, Query value, Top list, Table | A telemetry query over metrics, logs or spans, with formulas. These cells are drawn by the dashboard widget renderers and edited with the dashboard query builder. | Same as the dashboard widget |
| Log stream (`log_stream`) | Log lines matching a search, with the columns you pick | `query`, `columns`, `limit` |
| Trace list (`trace_list`) | Spans matching a search, newest or slowest first | `query`, `sort` (`time` or `duration`), `limit`, `entryOnly` (one span per request) |
| Event stream (`event_stream`) | Deploys, config changes, feature flags and other change events | `query` (free text plus `service:`, `env:`, `version:`, `kind:`, `source:`, `author:`, `host:` or tag terms), `kinds`, `limit` |
| Monitor status (`monitor_summary`) | Monitors by status, with uptime | As the dashboard widget |
| SLO | Attainment, error budget and burn rate | As the dashboard widget |
| Alert list (`alert_list`) | Open, triggered or acknowledged alerts | As the dashboard widget |
| Alert summary (`alert`) | One alert with its activity log | `alertId` |
| Incident summary (`incident`) | One incident: state, impact and its latest updates | `incidentId` |
| Image | An uploaded screenshot or diagram, with alt text and a caption | `src` (https URL, same-site path or a PNG, JPEG, GIF or WebP data URI), `alt`, `caption` |

Every cell has an `id`, a `type`, a `title` (empty means an automatic one) and its `options`. Cells can
also have:

- `time`: a time range that overrides the notebook's;
- `size`: chart height, `s`, `m` or `l`;
- `marks`: moments highlighted on the cell's charts, such as an alert firing or a deploy;
- `snapshot`: frozen results (see [Live data and snapshots](#live-data-and-snapshots)).

Query, log and trace cells have **Open in Metrics explorer**, **Log explorer** or **Trace explorer**
in their menu, with the same query and window.

### Time range

The notebook's time range is either **relative**, such as `{ "preset": "4h" }` (a number and `m`, `h`,
`d` or `w`, from 1 minute to 400 days, ending now), or **fixed**, such as `{ "from": 1765400000000,
"to": 1765403600000 }` (epoch milliseconds). Any cell can override it with its own range (the clock
button on the cell).

Drag across a chart to zoom in. A zoom changes what you see, not the notebook: **Reset** goes back
to the notebook's range and **Keep** makes the zoomed range the notebook's. People with the viewer
role can pick any range, but only for themselves.

### Template variables

Template variables work as they do on dashboards: `{ "name": "service", "tag": "service", "source":
"spans", "default": "checkout" }` is used as `$service` in queries and cell titles, and the picker
above the cells offers the values seen in telemetry. `*` means every value. The picked values are
part of the URL (`?var_service=search`), so a link opens the notebook as you saw it. Picking a value
does not change the notebook; to change the default, edit the variable.

### Live data and snapshots

Cells are **live** by default: each one queries its data when it is shown and, over a relative time
range, refreshes every minute while the notebook is open (the pause button stops that). A
**snapshot** freezes a cell's current result into the notebook as JSON, along with the window it
covers, when it was taken and by whom. A frozen cell shows a snowflake badge, never queries again
and keeps its data after the raw telemetry is deleted. That is what postmortems need.

- **Snapshot data** in a cell's menu freezes that cell. **Snapshot all data** in the notebook's ⋯
  menu freezes every data cell.
- **Use live data** in a cell's menu, or **Use live data everywhere** in the ⋯ menu, deletes snapshots.
  The version history keeps them, so a restore brings them back.
- Editing a frozen cell's query, type or time range makes it live again; changing its title or
  height does not.
- Results are shrunk to fit a snapshot (2 MB per cell): graphs lose series and then points, lists lose
  rows from the end and long log lines are cut. A trimmed graph says what was dropped in its warnings.
- Text and image cells have nothing to freeze. Cells that fail or have nothing to show yet (an error,
  a missing alert, a query that isn't finished, data that is too large even after trimming) are
  skipped and the response says why.

## Writing

The editor saves by itself about a second after you stop typing; ⌘S (Ctrl+S) saves at once.

- **Add a cell** with the "+" between cells, or type `/` at the start of an empty line in a text cell
  to open the **slash menu**. Type to filter (for example `/logs`, `/slo` or `/deploys`), then press
  Enter. The text cell is split at that point and the new cell goes in between.
- **Cell header** (hover a cell): a drag handle to move it, the cell's own time range, Edit, and a
  menu with the height, duplicate, move up or down, snapshot, comment, copy a link to the cell, the
  explorer links and delete.
- **Text cells** support CommonMark plus GitHub tables, task lists, strikethrough and callouts
  (`> [!NOTE]`, `TIP`, `IMPORTANT`, `WARNING` and `CAUTION`). Double-click one to edit it;
  ⌘Enter or Escape finishes.
- **Images**: paste an image anywhere in the notebook, drop a file on it or use the Image cell. Images
  are stored inside the notebook as data URIs. Large pictures are scaled down to 1,600 pixels on the
  longest side and re-encoded to fit about 1.5 MB; GIFs are kept as they are, so a GIF larger than
  that is refused. An image cell can also show an https URL.
- **Outline**: the headings of the text cells, plus the titles of data cells, in a side panel. Click
  one to scroll there.

## Starting from an alert or an incident

**Notebook** on an alert page (`POST /notebooks/from-alert/:id`) creates an investigation around the
alert:

- Its time range is fixed: from an hour before the alert triggered to 30 minutes after, or to 15
  minutes after it resolved if that is later.
- Every graph is marked where the alert **triggered**, was **acknowledged** and was **resolved**.
- It contains:
  - the alert summary cell;
  - for a query monitor, the monitor's own queries with its warning and critical thresholds drawn on
    the graph; for any other monitor, the percentage of passing checks by location on a fixed 0–100%
    axis, plus check duration for HTTP, API, browser, TCP, DNS, ping and TLS checks; and the
    monitor's status;
  - when the alert has a telemetry service: its error rate and p95 latency, error logs, failing
    requests and the changes before the alert. The service is the one the alert fired for when the
    monitor groups by `service` (error tracking, APM), otherwise the alert service's telemetry name.
    It is the default of the notebook's `$service` variable.
- The notebook is linked to the alert and the service. The alert's activity log gets a note, with a
  link, that the notebook was created.

**Create notebook** in an incident page's menu (`POST /notebooks/from-incident/:key`) starts a
postmortem draft:

- A facts table: the incident, severity, services, commander, impact window, customer impact and a
  review status of Draft.
- The incident's summary, the incident summary cell, and sections for the impact and the timeline,
  built from the incident's timeline.
- Error rate, latency, request, error log, failing request and change cells over the incident
  window (from 30 minutes before the impact started to 30 minutes after it ended), marked where the
  impact started and where the incident was declared and resolved.
- The root cause, then sections for contributing factors, what went well, what went poorly, where we
  got lucky and action items.

The incident's timeline gets a link to the notebook. The graphs stay live: freeze them with
**Snapshot all data** once the review is final.

A notebook's links show as chips under its title and open the service, alert or incident. **Edit
links** (or **Link a service or incident**) changes them (`PATCH /notebooks/:id/links`). The
notebook list can be filtered by any of them (`/notebooks?service=<id>`, `?incident=<id>` or
`?alert=<number>`), which is how you find the notebooks about a service.

## Templates

| Template | Contents | Needs |
| --- | --- | --- |
| Postmortem | Facts, summary, impact, timeline, root cause, graphs of the incident window, error logs, failing requests, changes and action items | An incident (optional) |
| Investigation | Hypotheses next to live error rates, latency, error logs, slow traces and recent changes | A service |
| Weekly service review | A week of traffic, errors, latency, SLOs, monitors, open alerts and deploys for one service | A service |
| Capacity review | CPU, memory, disk and load per core by host over 30 days, with watch and act thresholds, a headroom table and a forecast | Nothing |

Built-in templates are generated when they are used, so they pick up the chosen service's telemetry
name (from its service definition, else its name in lowercase) and SLOs.

**Save as template** in the ⋯ menu turns any notebook into a team template, with a name and a
description for the gallery. Snapshots and marks are dropped and a fixed time range becomes the
smallest relative range that covers it (a 3-hour window becomes "last 4 hours"), so the template
always starts live. A notebook created from a template is a copy with new cell ids: later changes
to the template don't reach it.

## Collaboration

### Presence and cell locks

Everyone who has the notebook open shows as an avatar in the header; hover one to see which cell
they are on. When someone edits a cell, the cell shows "Grace is editing" to everyone else. If you
open it anyway, a notice warns you that whoever saves last wins for that cell (the history keeps
both).

Each browser tab sends a heartbeat every 15 seconds. Presence expires after 45 seconds without a
heartbeat, and a lock after 60 seconds, so a closed laptop never keeps a cell marked. Locks are
advisory: neither the editor nor the API refuses a save from someone who does not hold the lock.

### Concurrent saves

Every save says which version it was based on. If someone else saved in between, the server
answers `409` with the current notebook, and the editor merges cell by cell:

- When you changed different cells, their changes are applied under yours and your edits are saved
  on top. A notice says the two were merged.
- When you both changed the same cell, your edits are held back and a banner says who changed the
  cells you are editing. **Load their version** drops your edits; **Keep mine** overwrites theirs.
  The history keeps both.

Other people's saves arrive over the notebook's event stream, so an idle editor stays up to date.

### Comments and mentions

Comment on a cell from its menu, or on the whole notebook from the comments drawer. Threads can be
replied to and **resolved**; a reply reopens a resolved thread. Type `@` to mention someone; mentions
are highlighted in the comment.

- Mentioned people are notified through their enabled contact methods, such as email, chat and
  webhooks. Never through pagers or text messages: those are for alerts.
- Mentions also appear in `GET /notebooks/mentions`.
- Only the author or an admin can edit or delete a comment. Deleting a thread's first comment deletes
  its replies.
- Links open the notebook at the cell, with the thread open: `/notebooks/:id?cell=<cellId>&comment=<commentId>`.

## History

Every save makes a **version**, with its author and a short summary of what changed ("Edited 2
cells", "Snapshot of 7 cells", "Restored version 3"). Saves by the same person within 5 minutes
update their latest version instead of adding another one.

The history panel lists the versions. Each one opens a diff against the version before it: cells
added, removed, moved and edited, with a line diff for text. **Restore** saves an old version as a
new one, so nothing is lost. The newest 200 versions are kept. When a notebook's history passes
100 MB, the oldest versions go; the newest 10 always stay.

## Sharing

**Share** creates a **read-only link** that works without signing in. The link expires after 1 hour,
1 day, 7 days, 30 days or 90 days, and you can revoke it at any time. The share dialog lists the
notebook's links with their view counts.

- A **live** link renders the notebook's current content and data each time it is opened.
- A **frozen** link stores a copy of the notebook when the link is made: cells you already froze keep
  their snapshots and every other data cell is frozen then, errors included. The reader sees exactly
  what the link showed when you made it, even if the notebook changes later.
- The page is rendered on the server as plain HTML: no scripts, a strict content security policy,
  no framing and no indexing by search engines.
- It shows data as an anonymous reader may see it. For example, private incidents are hidden.
- Times are in the owner's time zone, or `?tz=Europe/Paris`.
- The token is signed with the server secret and names the share. Revoking the share, its expiry or
  deleting the notebook ends the link at once. Expired and revoked links are deleted a week later.

## Scheduled reports

**Scheduled report** in the ⋯ menu emails the notebook every week on a weekday and hour in a time
zone you choose. At that time Opsvorn:

1. freezes every data cell;
2. emails the frozen page to up to 20 addresses, with a link to read it in a browser;
3. posts a link to the same frozen copy on the notification channels you pick (configure them on
   the [Notification channels](notification-channels.md) page);
4. records the send time and any error on the report.

The link is valid for 30 days. **Send now** sends a report straight away. Email needs SMTP in
**Settings → Delivery**. If one part fails, such as email or a channel, the parts that worked still
go out, and the error is shown in the report dialog.

## Import and export

- **Export as JSON** (`GET /notebooks/:id/export?format=json`) downloads
  `{ "opsvorn": "notebook", "version": 1, "exportedAt": "…", "notebook": { … } }` with everything,
  snapshots included. **Import** (`POST /notebooks/import`) accepts that file or a bare notebook
  object and creates a new notebook with new cell ids.
- **Export as Markdown** (`?format=markdown`) writes a portable document:
  - Text cells stay as written.
  - Graphs become SVG images inlined as data URIs.
  - Numbers, top lists, tables, logs, traces and events become Markdown tables.
  - Uploaded images stay inline.
  - The file reads in any Markdown viewer. Live cells are resolved at export time.

## The list

`/notebooks` lists notebooks with search (titles, descriptions and tags), a tag filter, and tabs for
**All**, **Mine**, **Favorites**, **Recent** (the ones you opened lately) and **Templates**. The All
tab also lists the latest comments that mention you. Each row shows the owner, the links, how many
cells are frozen and when it was last edited; clicking a link chip filters the list by that
service, alert or incident. Star a notebook to add it to your favorites.

## API reference

All endpoints are under `/api/v1`. Reads, comments, favorites, presence and cell rendering need the
**viewer** role; creating, editing, deleting, snapshots, shares and reports need **responder**. Writes
are recorded in the audit log. Timestamps are ISO strings; times inside cells and snapshots are
epoch milliseconds.

| Method | Path | Role | Purpose |
| --- | --- | --- | --- |
| GET | `/notebooks?view&q&tag&serviceId&incidentId&alertId&limit` | viewer | List. `view` is `all` (default), `mine`, `favorites`, `recent` or `templates`. `limit` defaults to 100, max 500. |
| GET | `/notebooks/tags` | viewer | Tags in use, most used first: `[{ tag, count }]` |
| GET | `/notebooks/templates` | viewer | Built-in and saved templates |
| GET | `/notebooks/mentions?limit` | viewer | Comments that mention you, newest first |
| GET | `/notebooks/people` | viewer | People who can be mentioned |
| POST | `/notebooks/render` | viewer | `{ cell, time, variables?, values?, width? }`: what a cell shows right now (the editor's preview) |
| POST | `/notebooks` | responder | Create `{ title, description?, tags?, time?, variables?, cells? }` |
| POST | `/notebooks/import` | responder | Create from an export |
| POST | `/notebooks/from-template` | responder | `{ template, title?, serviceId?, incident? }`. `template` is a built-in name or a saved template's id. `incident` is a key such as `INC-42` (postmortems). |
| POST | `/notebooks/from-alert/:id` | responder | Investigation of an alert |
| POST | `/notebooks/from-incident/:key` | responder | Postmortem of an incident (`INC-42`, `42` or uuid) |
| GET | `/notebooks/:id` | viewer | The notebook (also records the view) |
| PUT | `/notebooks/:id` | responder | Save `{ updatedAt, sessionId?, title, tags, time, variables, cells, description? }`. `updatedAt` is the version you edited; `409` with `{ error, notebook }` if someone saved since. |
| PATCH | `/notebooks/:id/links` | responder | `{ serviceId?, incident?, alertId? }`; `null` unlinks |
| DELETE | `/notebooks/:id` | responder | Delete, with its history, comments, share links and scheduled report |
| POST | `/notebooks/:id/clone` | responder | Copy with new cell ids (snapshots are kept) |
| POST | `/notebooks/:id/template` | responder | `{ title?, description? }`: save as a template |
| PUT | `/notebooks/:id/favorite` | viewer | `{ favorite }` |
| GET | `/notebooks/:id/versions` | viewer | Versions, newest first |
| GET | `/notebooks/:id/versions/:v` | viewer | One version with its content |
| POST | `/notebooks/:id/versions/:v/restore` | responder | Save version `v` as a new version |
| POST | `/notebooks/:id/snapshot` | responder | `{ cellIds?, values?, updatedAt?, sessionId? }`: freeze these cells (every data cell when `cellIds` is absent or null) → `{ notebook, taken, skipped }`. `400` with `{ error, skipped }` when nothing could be frozen; `409` when `updatedAt` is not the current version. |
| GET / POST | `/notebooks/:id/comments` | viewer | List, or add `{ body, cellId?, parentId?, mentions? }` |
| PATCH / DELETE | `/notebooks/:id/comments/:cid` | viewer | `{ body?, resolved? }`, or delete (author or admin) |
| GET | `/notebooks/:id/live?session` | viewer | Event stream (see [Realtime](#realtime)) |
| POST | `/notebooks/:id/presence` | viewer | Heartbeat `{ sessionId, cellId?, editing? }` → `{ users, locks, conflict? }` |
| DELETE | `/notebooks/:id/presence/:session` | viewer | Leave |
| GET / POST | `/notebooks/:id/shares` | responder | List, or create `{ expiresIn: "1h"\|"1d"\|"7d"\|"30d"\|"90d", frozen?, values? }` → the share with its `url` (only returned now) |
| DELETE | `/notebooks/:id/shares/:sid` | responder | Revoke |
| GET | `/notebooks/:id/export?format=json\|markdown&values` | viewer | Download |
| GET / PUT / DELETE | `/notebooks/:id/report` | viewer / responder | The schedule: `{ enabled, weekday (0 = Sunday), hour, timezone, recipients, channelIds }` |
| POST | `/notebooks/:id/report/send` | responder | Send now → `{ url, emailed, channels, error }` |
| GET | `/shared/notebooks/:token?tz` | none | The read-only page (outside `/api/v1`) |

### Examples

```sh
OPSVORN=http://localhost:3000
KEY=vgl_…   # an API key with the responder role

# Start a postmortem from an incident and freeze its graphs
ID=$(curl -s -X POST -H "Authorization: Bearer $KEY" $OPSVORN/api/v1/notebooks/from-incident/INC-42 | jq -r .id)
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{}' $OPSVORN/api/v1/notebooks/$ID/snapshot | jq '{taken, skipped}'

# Create a notebook with a text cell and a graph
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' $OPSVORN/api/v1/notebooks -d '{
  "title": "Checkout latency",
  "tags": ["checkout"],
  "time": { "preset": "4h" },
  "cells": [
    { "type": "markdown", "options": { "text": "## What we know\n\n- p95 doubled at 14:05" } },
    { "type": "timeseries", "title": "p95 by endpoint", "options": { "queries": [
      { "name": "a", "source": "spans", "query": "service:checkout", "measure": { "agg": "p95", "field": "@duration" }, "groupBy": ["resource"] }
    ] } }
  ]
}'

# Append a cell: read, change, save with the version you read
NB=$(curl -s -H "Authorization: Bearer $KEY" $OPSVORN/api/v1/notebooks/$ID)
echo "$NB" | jq '.cells += [{ "type": "log_stream", "options": { "query": "service:checkout status:error" } }]' |
  curl -s -X PUT -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d @- $OPSVORN/api/v1/notebooks/$ID | jq .version

# Comment on a cell and mention someone
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{ "cellId": "<cell id>", "body": "@Grace Hopper is this the deploy?", "mentions": ["<user id>"] }' \
  $OPSVORN/api/v1/notebooks/$ID/comments

# A frozen read-only link for 30 days
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{ "expiresIn": "30d", "frozen": true }' $OPSVORN/api/v1/notebooks/$ID/shares | jq -r .url

# Email it every Monday at 09:00 New York time
curl -s -X PUT -H "Authorization: Bearer $KEY" -H 'content-type: application/json' $OPSVORN/api/v1/notebooks/$ID/report \
  -d '{ "weekday": 1, "hour": 9, "timezone": "America/New_York", "recipients": ["sre@example.com"] }' | jq .report.nextRunAt

# Export and import
curl -s -H "Authorization: Bearer $KEY" "$OPSVORN/api/v1/notebooks/$ID/export?format=json" > notebook.json
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d @notebook.json $OPSVORN/api/v1/notebooks/import | jq .id
curl -s -H "Authorization: Bearer $KEY" "$OPSVORN/api/v1/notebooks/$ID/export?format=markdown" > notebook.md
```

Cells sent without an `id` get one, a missing `title` means an automatic one, and option fields you
leave out take their defaults. Invalid notebooks are rejected with `400` and a message naming the
cell (numbered from 1) and the problem, for example `Cell 2 "p95 by endpoint": query a: …` or
`Cell 3: options.limit: …`.

## Realtime

`GET /notebooks/:id/live?session=<id>` is a server-sent event stream. Each event is a JSON object:

| `type` | When | Fields |
| --- | --- | --- |
| `presence` | On connect and whenever someone arrives, leaves, moves or starts or stops editing | `users` (`sessionId`, `userId`, `name`, `cellId`, `since`), `locks` (`cellId`, `sessionId`, `userId`, `name`, `expiresAt`) |
| `saved` | A save, snapshot or restore | `version`, `updatedAt`, `by`, `sessionId` (the saving tab, so it can skip its own) |
| `comments` | A comment was added, edited, resolved or deleted | `cellId` |
| `deleted` | The notebook was deleted; the stream ends | |
| `ping` | Every 25 seconds | `at` |

When the stream closes, that tab's presence and locks go at once.

## Data model

| Table | Holds |
| --- | --- |
| `notebooks` | Title, description, tags, time range, variables and cells as JSON (snapshots included), the template flag, the owner and last editor, links to a service, alert and incident, the version number |
| `notebook_versions` | The content of every version, with its author and summary |
| `notebook_comments` | Comments: cell id (null for the notebook), thread parent, mentions, resolution |
| `notebook_shares` | Share links: expiry, revocation, view count and, for frozen links, the frozen content |
| `notebook_favorites`, `notebook_views` | Favorites and the last time each person opened each notebook |
| `notebook_reports` | One weekly report schedule per notebook, with its next run, last send and last error |

Background loops:

- `notebook-reports` sends due reports every minute, on the leader. Each report's next run is
  booked before it is sent, so a failing report is not retried every minute.
- `notebook-presence` sweeps expired presence and locks every 15 seconds, on every instance.
- `notebook-share-prune` deletes old expired and revoked links every hour, on the leader.

## Dev data

```sh
PORT=4021 pnpm --filter @opsvorn/server exec tsx scripts/dev-notebooks.ts
```

This starts Opsvorn in memory with the demo's people, services, monitors, status page and SLOs, the
shop's telemetry (the last 24 hours fill in a few minutes after startup) and the demo incidents. It
also seeds:

- **Grace's postmortem** of last week's slow search incident. It went through five versions and
  has frozen graphs, logs and traces, a resolved thread with Alan, an open comment for Ada and a
  public link.
- **Katherine's live Stripe investigation**, started from the team's **Payment processor outage**
  template.
- **The weekly Checkout review**, with its Monday report.
- **Alan's on-call handoff**.

Sign in as `dev@example.com` (Ada, the owner) or `grace@`, `alan@` or `katherine@example.com`; every
password is `opsvorn-dev-pass`. Set `OPSVORN_DEV_TELEMETRY=0` for a faster start without the telemetry
feed: live graphs are then empty, but snapshots still show. The same notebooks are seeded by
`scripts/demo-notebooks.ts` as part of `pnpm demo`.

## Limits

| Limit | Value |
| --- | --- |
| Cells | 200 per notebook |
| Notebook size | 20 MB serialized, snapshots and images included |
| Snapshot | 2 MB per cell (larger results are trimmed) |
| Image | About 1.5 MB (a 2,000,000-character data URI); URLs 2,000 characters |
| Title, cell title | 200 characters |
| Text cell | 50,000 characters |
| Tags | 20 per notebook, 60 characters each |
| Template variables | 20 |
| Trace list, event stream | 200 rows |
| Comment | 5,000 characters, 20 mentions |
| Versions | The newest 200; history beyond 100 MB is pruned (the newest 10 stay) |
| Report | 20 email addresses, 10 channels |
| Share link | 1 hour to 90 days |
| List | 100 by default, 500 max |

## Known limitations

- **Presence and locks live in each server's memory.** With several instances, people connected to
  different instances don't see each other. Saves and comments still work.
- **Locks are advisory.** A save from someone who doesn't hold the lock is accepted; the conflict
  banner shows if both changed the same cell.
- **Snapshots keep the cell's stored time range.** Zooming a frozen cell doesn't requery, and
  snapshotting after zooming freezes the notebook's range rather than the zoomed one.
- **Images live inside the notebook**, so every version that contains them stores them again. Large
  screenshots make the history grow quickly.
- **Report emails are HTML with inline SVG charts.** Some email clients strip SVG or styles; the
  "Open in browser" link always works.
- **Trace and log rows in a snapshot** keep their content, but their links open the explorers, which
  return nothing once the raw data has aged out.
- **Comments on a deleted cell** stay in the comments drawer under "a deleted cell". Deleting a cell
  can't be undone, except by restoring a version.
- **Anyone with viewer access can render any cell** through `/notebooks/render`. That is the same data
  they can already query in the explorers.
- **There are no per-notebook permissions.** Anyone with the responder role can edit or delete any
  notebook; the owner is shown, not enforced.
