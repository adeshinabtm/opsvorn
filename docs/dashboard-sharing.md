# Dashboard sharing

Dashboards leave Opsvorn in four ways:

- **Share links** open a read-only copy of a dashboard for people without an Opsvorn account. A link
  can be public, protected by a password, or limited to invited email addresses and domains.
- **Embeds** put a dashboard in an iframe on an internal wiki, a status board or a customer portal.
  Only the sites you list can frame it.
- **Scheduled reports** email a rendered dashboard (PDF, PNG or SVG, plus CSV data) and post it to
  notification channels every day, week or month, or on a cron schedule.
- **Graph snapshots** send one widget, or the whole dashboard, as an image to channels.

Every saved change to a dashboard is kept as a **version**. You can compare any two versions widget
by widget, preview an old version and restore it. A deleted dashboard can be brought back with its
links, reports and history for 30 days.

| Piece | Where |
| --- | --- |
| Model, API types, limits, the version diff and link option helpers (shared with the web UI as `@shared/dashshare`) | `apps/server/src/shared/dashshare.ts` |
| Version history, diffs, restore, deleted dashboards | `apps/server/src/dashshare/versions.ts` |
| Share links, embeds, the sharing policy and view logs | `dashshare/links.ts` |
| Public pages and their API (`/share/d/:token`, `/share/api/d/:token/*`): access, sign-in, rate limits, widget data | `dashshare/public.ts` |
| Server-side rendering (SVG, email HTML, CSV) and the headless browser capture | `dashshare/render.ts` |
| Scheduled reports and deliveries | `dashshare/reports.ts`, `dashshare/mail.ts` |
| Graph snapshots and the public image route (`/share/snap/:file`) | `dashshare/snapshots.ts` |
| The background loop | `dashshare/runtime.ts` |
| The hook that records a version when the dashboard editor saves | `dashshare/hooks.ts`, called from `api/dashboards.ts` |
| HTTP API (`/api/v1/dashboards/...`) | `apps/server/src/api/dashshare.ts` |
| Tables | `apps/server/src/db/schema.ts`, section `dashshare` (see [Data model](#data-model)) |
| Web UI: the Sharing page (`/dashboard-sharing`), the share dialog, history drawer, snapshot and report dialogs, and the public page | `apps/web/src/pages/dashshare/` |
| Tests | `apps/server/test/dashshare*.test.ts` |
| Demo and dev data | `apps/server/scripts/demo-dashshare.ts`, `scripts/dev-dashshare.ts` |

## Version history

Saving a dashboard in the editor records a version. If the history doesn't have the state from
before the edit yet, that state is recorded first, so the first edit of an older dashboard can be
undone too. Each version keeps the dashboard's title, description, tags, default time range,
variables and widgets, along with its author and time.

A dashboard's first version is recorded at its first save in the editor, the first time anyone
opens its history, or the next pass of the background loop, whichever comes first.

| Kind | Recorded when |
| --- | --- |
| `created` | The first version of a dashboard that hadn't been changed since it was created. |
| `baseline` | The first version of a dashboard that had already been changed, such as one that existed before history did. Its summary is "Earliest saved version" and its author is the last person the audit log shows creating, importing, cloning, updating or restoring it. |
| `edit` | A save in the dashboard editor. |
| `restore` | A restore of an older version. |
| `external` | A change made outside the editor, such as through the API, an import or another module. The background loop notices these and takes the author from the latest update in the audit log. |

A version identical to the one before it is not recorded. Each dashboard keeps its newest 100
versions, plus any older ones less than 90 days old.

### Comparing versions

Each version in the history drawer has a summary such as "Title changed, 2 widgets changed, 1
widget resized". Opening a version shows what changed against the version before it, the dashboard
as it is now, or any other version:

- **Dashboard:** changes to the title, description, tags and default time range.
- **Variables:** each variable is marked added, removed or changed, with its changed fields.
- **Widgets:** each widget is marked `added`, `removed`, `changed`, `moved` (to a new place on the
  grid or into another group) or `resized` (same place, new size). A changed widget lists every
  field that changed by its path, such as `options.queries[a].query`, with the values before and
  after. A widget inside a group names its group.

**Preview** draws the old version read-only, with live data for the current time range and
variables. **Restore** saves the old version as the dashboard (responder role). The restore is
itself a new version, so it can be undone.

### Deleted dashboards

The background loop notices when a dashboard with history no longer exists. It records who deleted
it (from the audit log) and when. For 30 days the dashboard appears under **Deleted dashboards** on
the Sharing page with its version count. Restoring it puts back its last version with the same id,
so its links, reports, snapshots and history work again. After 30 days its history, links and
reports are deleted.

## Share links and embeds

A link has a **kind** and a **mode**:

| | |
| --- | --- |
| `link` | A page at `/share/d/<token>`, with the dashboard's title, time range picker and variable pickers. |
| `embed` | The same page without the header (`?embed=1`), meant for an iframe. The share dialog gives an iframe snippet. |
| `public` | Anyone with the URL. |
| `password` | Viewers enter a password (8 to 200 characters). |
| `invite` | Viewers sign in with an email address on the link's invite list, such as `ana@partner.io`, or a domain entry such as `@example.com`. Opsvorn emails them a 6-digit code and a one-click sign-in link. |

The token is 32 random bytes (43 URL-safe characters). It is shown once, when the link is created or
rotated. Opsvorn stores only its SHA-256 hash and its first 6 characters, which identify the link in
lists. To get a working URL again, **rotate** the link: the old URL stops working at once.

A link's **status** is `active`, `expired` (past its expiry date), `revoked`, or `disabled` (the
sharing policy turned off public links or embeds). A revoked link can't be edited or brought back;
create a new one.

### What a link shows

| Option | |
| --- | --- |
| Time range | **Locked** to one relative range, such as the last 4 hours. Or **selectable**: viewers pick a range up to a maximum span (such as 1 day) within a maximum lookback (such as 14 days). |
| Variables | Each variable is **locked** to one value, or viewers can pick from a list of **allowed** values. The first allowed value is the default. A variable without a rule is locked to its dashboard default. |
| Hidden widget kinds | Widget types left off the shared page. Log streams are hidden by default because log lines can contain personal data. The empty space they leave is closed up: widgets move left along their row, then the grid compacts upward. |
| Auto-refresh | Off, 30 s, 1 min, 5 min or 15 min. |
| Theme | Dark or light. |
| Title | Shown instead of the dashboard title. |
| Allowed sites (embeds) | The origins that may frame the embed, such as `https://wiki.example.com` or `https://*.example.com`. If the list is empty, any site can frame it. |
| Expiry | An optional date. The sharing policy can set a maximum. |

The server enforces every rule. A widget request names a widget, and the server rebuilds the query
from the saved widget, using the variable values the link allows and the time range clamped to the
link's limits. Queries sent by the client are only used to work out which widget inside a group is
asking. A viewer can't run their own queries, pick a variable value the link doesn't allow, or read
outside its time window. Status widgets (monitor summary, SLO and alert list) are served as
snapshots: the page gets their counts, names and states, but not the ids or filters behind them.

Shared page URL parameters: `t=<range>` (one of the selectable ranges), `var_<name>=<value>`,
`theme=light`, `embed=1` (no header) and `tv=1` (TV mode: larger type, and a refresh every minute
when the link has no auto-refresh of its own).
Sign-in emails add `magic=<token>`. Reports and snapshots use `render=1` and `single=1` internally.

### Who's watching

Each link counts its views: at most one per visitor every 30 minutes, so auto-refresh and reloads
count once. Each view records a salted hash of the visitor's IP address, their browser family (for
example "Chrome on macOS" or "curl") and, for invite-only links, the email they signed in with. The
share dialog shows the total, the last 7 days and the number of distinct visitors. Responders and
above see the full view log. Views are kept for 90 days.

### Signing viewers out

Rotating a link, changing its password or its mode, or removing someone from the invite list signs
the affected viewers out. They have to sign in again. Renaming a link or changing what it shows does
not.

### The sharing policy

Admins set the policy on the Sharing page's **Policy** tab:

| Setting | Effect |
| --- | --- |
| Public links | Off: public links stop working, including existing ones, and snapshot images are no longer served. Password and invite-only links keep working. |
| Embeds | Off: every embed stops working. |
| Maximum expiry | The longest expiry, in days, for new links and changed expiries (0: no limit). A new link that doesn't set an expiry gets the maximum; no expiry, or a later one, is refused. Existing links keep their expiry. |

**Revoke all…** on the **Links & embeds** tab (admins only) revokes every public link, every embed,
or every link and embed at once.

## Scheduled reports

A report renders a dashboard on a schedule and sends it:

- **Schedule:** daily, weekly (on a weekday), monthly (on a day from 1 to 31; short months use
  their last day) or a five-field cron expression. A report runs at most once an hour. Times are in
  the report's time zone.
- **Content:** a relative time range of up to 90 days, values for the dashboard's variables, and a
  format.
- **Recipients:** up to 50 email addresses and up to 10 notification channels, with at least one of
  either.

| Format | Email attachments |
| --- | --- |
| `auto` (default) | A PDF and a PNG when `OPSVORN_BROWSER_PATH` is set, otherwise an SVG image |
| `pdf` | A PDF and a PNG, drawn in the browser |
| `png` | A PNG, drawn in the browser |
| `svg` | An SVG image. The browser is never used |

Reports are drawn in the light theme, without log streams. A PNG is also shown inline in the email.
Every report email has a summary of each widget as plain HTML tables, so it still reads in clients
that strip images, and a CSV of each widget's data (up to 30 widgets). Channels get a message with
the time range, up to 5 variable values, the dashboard link and a public image of the dashboard as
sent, kept for 30 days.

`pdf` and `png` always try the browser. Without `OPSVORN_BROWSER_PATH`, that is Playwright's own
Chromium, if one is installed. If the browser can't render the report, it falls back to an SVG image
and the delivery is `partial`, with a note saying why.

Each send is a **delivery**:

| Status | Meaning |
| --- | --- |
| `ok` | Every recipient and channel got it. |
| `partial` | Some got it, or the browser failed and the report was sent as SVG. Its error says what went wrong. |
| `failed` | None got it, for example because the dashboard was deleted or email isn't configured. |

A delivery also records its trigger (schedule or manual), its renderer, the attachments and the
image link. Each report keeps its last 100 deliveries. **Send now** delivers a report at once
without moving its schedule.

Before sending a due report, the background loop claims it by moving its next run forward. Two
servers or a slow tick therefore never send it twice. A failed report is not retried until its next
run. A report whose schedule can no longer be read is paused.

## Graph snapshots

**Send snapshot…** in the dashboard's More menu renders one widget, or the whole dashboard, with the
current time range (up to 90 days, not ending in the future) and variable values. Dates on the image
are in UTC. The format is `auto` (a PNG when `OPSVORN_BROWSER_PATH` is set, otherwise an SVG), `png`
(tries the browser, and draws SVG with a note saying why if it fails) or `svg`. You can post it with
a message to up to 10 channels. Images are kept for 30 days at an unguessable URL,
`/share/snap/<id>.png` or `.svg`, so chat apps can fetch them. They're only served while the policy
allows public links: otherwise the URL returns 403, and 410 once the image has expired. The Sharing
page's **Snapshots** tab lists every snapshot and report image, with the channels each one went to.

### Rendering

`render.ts` runs each widget's saved queries on the server. Charts are drawn as SVG (lines, areas,
bars, values with trends, top lists, tables, status widgets, notes and groups). Log streams are
replaced by the message "Log streams are not included in reports". Other widget types are drawn as
line charts when they have saved queries, and otherwise as "Open the dashboard to see this widget".
It also produces email-safe HTML and CSV.

Set `OPSVORN_BROWSER_PATH` to a Chromium or Chrome executable for pixel-exact PNG and PDF renders.
Opsvorn then opens the shared page in headless Chromium with a render token: a signed, unstored token
for one dashboard, range and set of variable values that expires after 5 minutes. Browser renders
need the server's own HTTP port (`PORT`) and the built web app.

## The Sharing page

`/dashboard-sharing` brings all of this together for the organization:

| Tab | |
| --- | --- |
| Links & embeds | Every link and embed with its dashboard, access, creator, views, last view, expiry and status. Filter by status, kind, access or text. Open a dashboard's share dialog, or revoke or delete links, one at a time or several at once. Admins also get **Revoke all…**. |
| Reports | Every report with its schedule, recipients, next run and last result. See its deliveries, send it now, pause or resume, edit or delete it. |
| Snapshots | Snapshot and report images, newest first. Deleting one stops its image URL working. |
| Deleted dashboards | Dashboards deleted in the last 30 days, with who deleted them, their widget and version counts and when they'll be gone for good, plus Restore. |
| Policy | The sharing policy, which only admins can change. |

On a dashboard:

- **Share** (or **Shared**, when the dashboard has a working link) opens the share dialog. There you
  can create and edit links and embeds, copy URLs and iframe snippets, rotate and revoke links, and
  see view logs.
- The **Version history** button opens the history drawer.
- The More menu has **Send snapshot…** and **Schedule report…**.
- The dashboard list shows a **Shared** badge on dashboards with a working link.

Viewers can browse history. Responders and above can share, restore, schedule and send. Admins
manage the policy and Revoke all.

## Security

- **Tokens.** Link tokens are 256-bit random values. Only their SHA-256 hash is stored.
- **Passwords.** Passwords are hashed with scrypt. Password attempts are rate-limited.
- **Invite-only sign-in.** The sign-in form gives the same answer for invited and uninvited
  addresses, and only invited people get an email. Codes and magic links work once, for 15 minutes.
  A code allows 10 attempts. Invite-only links need SMTP to be configured in the system settings:
  without it, the sign-in form answers 503.
- **Access tokens.** A successful sign-in returns a signed access token that is valid for 7 days. It
  is set as an HttpOnly cookie scoped to the link's API path. Embeds on https get `SameSite=None`.
  The page also keeps the token in session storage and sends it as the `x-opsvorn-share-access`
  header, so embeds work in browsers that block third-party cookies.
- **Headers.** The shared page and its API send `cache-control: no-store`. The page also sends
  `x-robots-tag: noindex, nofollow`. Snapshot images send `x-robots-tag: noindex`, a restrictive
  content security policy, and can be cached for up to an hour.
- **Framing.** A link page sends `frame-ancestors 'self'` and keeps `X-Frame-Options`. A working
  embed sends `'self'` plus its allowed sites, or `*` when there are none, and drops
  `X-Frame-Options`. When a browser loads an embed in an iframe (`Sec-Fetch-Dest: iframe`) and the
  `Referer` is a site that isn't on the embed's list, Opsvorn returns a 403 page explaining that the
  dashboard can't be embedded there.
- **Browser private-network blocking.** Browsers increasingly block pages on public sites from
  framing private-network addresses (Chromium's Local Network Access). Embeds work when Opsvorn has a
  public address, or when the embedding site is on the same private network.

Public rate limits are per server instance, in fixed windows:

| Limit | |
| --- | --- |
| Page and dashboard loads | 120 per minute per IP |
| Widget data | 1200 per minute per link (all viewers together), 600 per minute per IP |
| Password attempts | 10 per 15 minutes per link and IP |
| Sign-in emails | 5 per 15 minutes per link and IP, and 3 per 15 minutes per link and address |
| Code and magic-link sign-ins | 20 per 15 minutes per link and IP, together |

Creating, updating, rotating, revoking and deleting links, policy changes, report changes and sends,
snapshots and restores are written to the audit log.

## API reference

These routes are under `/api/v1`, with session or API key authentication.

| Method and path | Role | |
| --- | --- | --- |
| `GET /dashboards/:id/versions` | viewer | The history, newest first |
| `GET /dashboards/:id/versions/:version` | viewer | One version with its content |
| `GET /dashboards/:id/versions/:version/diff?against=previous\|current\|<n>` | viewer | `{ from, to, diff }` |
| `POST /dashboards/:id/versions/:version/restore` | responder | Restores the version and returns the dashboard |
| `GET /dashboards/deleted` | viewer | Deleted dashboards that can still be restored |
| `POST /dashboards/deleted/:id/restore` | responder | Brings one back |
| `GET /dashboards/sharing-policy` | viewer | The policy |
| `PUT /dashboards/sharing-policy` | admin | `{ publicLinks?, embeds?, maxExpiryDays? }` |
| `GET /dashboards/shared-ids` | viewer | Ids of dashboards with a working link |
| `GET /dashboards/share-links?dashboardId=&status=&kind=&mode=&q=` | viewer | Links |
| `GET /dashboards/:id/share-links` | viewer | The links of one dashboard |
| `POST /dashboards/:id/share-links` | responder | Creates a link. Returns `{ link, token, url }` |
| `GET /dashboards/share-links/:linkId` | viewer | One link |
| `PATCH /dashboards/share-links/:linkId` | responder | `{ name?, mode?, password?, invitees?, options?, expiresAt? }` |
| `DELETE /dashboards/share-links/:linkId` | responder | Deletes a link |
| `POST /dashboards/share-links/:linkId/rotate` | responder | A new token: `{ link, token, url }` |
| `POST /dashboards/share-links/:linkId/revoke` | responder | Revokes a link |
| `POST /dashboards/share-links/bulk-revoke` | responder (admin for `all`) | `{ ids }`, `{ dashboardId }` or `{ all: true, mode?, kind? }`. Returns `{ revoked }` |
| `GET /dashboards/share-links/:linkId/views` | responder | `{ total, last7d, visitors, views }` |
| `GET /dashboards/reports?dashboardId=` | viewer | Reports |
| `POST /dashboards/reports` | responder | Creates a report |
| `GET`, `PATCH`, `DELETE /dashboards/reports/:reportId` | viewer, responder, responder | One report |
| `POST /dashboards/reports/:reportId/send` | responder | Sends now. Returns the delivery |
| `GET /dashboards/reports/:reportId/deliveries?limit=` | viewer | Deliveries, newest first |
| `GET /dashboards/snapshots?dashboardId=&source=snapshot\|report&limit=` | viewer | Snapshots |
| `POST /dashboards/:id/snapshots` | responder | Takes a snapshot |
| `DELETE /dashboards/snapshots/:snapshotId` | responder | Deletes one |

Link body (`POST`): `{ kind: 'link'|'embed', name, mode: 'public'|'password'|'invite', password?, invitees?, expiresAt?, options? }`.
`options` is a partial `ShareOptions`:
`{ range: { mode, value, maxSpan, maxLookback }, variables: [{ name, mode: 'locked'|'allowed', values }], hiddenKinds, refreshSec, theme, title, allowedOrigins }`.

Report body: `{ dashboardId, name, schedule: { frequency: 'daily'|'weekly'|'monthly'|'cron', hour, minute, weekday, monthday, cron, timezone }, range, variables, recipients, channelIds, format: 'auto'|'pdf'|'png'|'svg', enabled }`.
`PATCH` takes any of these fields except `dashboardId`.

Snapshot body: `{ widgetId?, range? | from?, to?, values?, theme?, format?: 'auto'|'png'|'svg', channelIds?, message? }`.

These public routes use the link token, or a snapshot's unguessable id, as their only authorization.
Everything but the images is sent with `no-store`:

| Method and path | |
| --- | --- |
| `GET /share/d/:token` | The web app's page, with the framing headers |
| `GET /share/api/d/:token` | `{ ok: true, ...PublicShare }`, or `{ ok: false, state, error, theme? }`. Sign-in screens (`password`, `invite`) return 200. `not_found` returns 404, `revoked` and `expired` return 410, `disabled` returns 403, and rate limits return 429. |
| `POST /share/api/d/:token/auth/password` | `{ password }`. Returns `{ ok, access }`, or 401 for a wrong password |
| `POST /share/api/d/:token/auth/email` | `{ email }`. Returns `{ ok: true, sent: true }` whether or not the address is invited. 400 for an invalid address, 503 when SMTP isn't configured |
| `POST /share/api/d/:token/auth/code` | `{ email, code }`. Returns `{ ok, access, email }` |
| `POST /share/api/d/:token/auth/magic` | `{ magic }`. Returns `{ ok, access, email }` |
| `POST /share/api/d/:token/widgets/:id/query`, `/logs`, `/data` | Widget data: `{ request, values }` (for `/data`: `{ widgetId?, from, to, values }`). 409 when the dashboard changed since the page loaded |
| `GET /share/api/d/:token/widgets/:id/snapshot` | A status widget's snapshot |
| `GET /share/snap/:id.png`, `/share/snap/:id.svg` | A snapshot or report image. 404 for an unknown id, 410 once expired, 403 while public links are off |

## Background loop

The `dashshare` loop runs every 60 seconds on the leader, starting 15 seconds after startup. Each
pass:

1. records baselines and external changes;
2. notices deleted dashboards;
3. purges dashboards deleted more than 30 days ago;
4. purges expired snapshots, used or expired sign-in codes, and view logs older than 90 days;
5. sends due reports.

Each step logs its own failure and doesn't stop the others.

## Data model

| Table | |
| --- | --- |
| `dashboard_versions` | Every saved state: dashboard id, version number, kind, content, content hash, author, time |
| `dashboard_deletions` | Deleted dashboards awaiting restore: who, when and the purge time |
| `dashboard_share_links` | Links and embeds: token hash and prefix, kind, mode, password hash, invitees, options, access epoch, expiry, revocation |
| `dashboard_share_views` | One row per counted view: visitor hash, browser family, email |
| `dashboard_share_codes` | One-time sign-in codes and magic links (hashed) with their attempts |
| `dashboard_reports` | Reports: schedule, range, variables, recipients, channels, format, next and last run |
| `dashboard_report_deliveries` | Report sends: status, renderer, channels, attachments, error, image |
| `dashboard_snapshots` | Rendered images (SVG or PNG bytes) with their range, channels and expiry |

Versions, links, reports and snapshots have no foreign key to `dashboards`, so they survive a
deletion and a restore. The policy is stored in system settings under `dashshare.policy`.

## Demo and dev data

`scripts/demo-dashshare.ts` seeds the following on top of the demo's "Acme Shop overview":

- a month of version history, including an accidental switch to staging that was later reverted;
- a public office TV link where viewers pick prod or staging;
- a wiki embed;
- a password-protected board pack;
- an invite-only link for the support team at example.com;
- a revoked incident link;
- view logs for these links;
- a weekly report with three past deliveries, one of which failed;
- a snapshot of the open alerts sent to the ops channel;
- "Black Friday war room", deleted two days ago and waiting to be restored.

`scripts/dev-dashshare.ts` starts Opsvorn in memory with this data, the demo shop's telemetry and a
local SMTP server that prints every email, including sign-in codes, to the console. Run it with:

```
PORT=4062 pnpm --filter @opsvorn/server exec tsx scripts/dev-dashshare.ts
```

Sign in as `dev@example.com` with the password `opsvorn-dev-pass`. The startup banner prints the
public, password and invite-only URLs.

## Tests

| Test file | Covers |
| --- | --- |
| `test/dashshare.test.ts` | History, diffs, restore and version retention; deleted dashboards; each link mode with sign-in and sign-out; expiry, revocation and rotation; bulk revoke (everything at once is admin-only); the policy; what a link shows (variables, ranges, hidden kinds, status widgets); framing; rate limits; view logs |
| `test/dashshare-reports.test.ts` | Schedules (time zones, month ends, cron); report validation; sends to email and channels; one send when two schedulers race; partial and failed deliveries; snapshots with SVG fallback, range and access checks, expiry and the image route |

`test/dashshare-helpers.ts` holds the shared fixtures. The tests use in-memory PGlite. To run them on Postgres, set `OPSVORN_TEST_DATABASE_URL` to an empty database, using a new database for each file:

```sh
createdb opsvorn_dashshare_test
OPSVORN_TEST_DATABASE_URL=postgres:///opsvorn_dashshare_test pnpm exec vitest run test/dashshare.test.ts
```

## Limits

| | |
| --- | --- |
| Links per dashboard | 50 |
| Invitees per link | 200 |
| Allowed sites per embed | 20 |
| Allowed values per variable | 50 |
| Password length | 8 to 200 characters |
| Signed-in viewers stay signed in | 7 days |
| Sign-in codes and magic links | 15 minutes, used once |
| View logs | 90 days |
| Reports per dashboard | 20 |
| Report recipients / channels | 50 / 10 |
| Report range | 90 days |
| Deliveries kept per report | 100 |
| Snapshot range | 90 days |
| Snapshot and report images | 30 days |
| Versions kept | The newest 100, plus any less than 90 days old |
| Deleted dashboards | Restorable for 30 days |

## Known limitations

- A dashboard created and deleted between two passes of the background loop, without being saved in
  between, has no history and can't be restored.
- Without a browser, snapshots are SVG files. Some chat apps, Slack among them, don't preview SVG
  images; they show a link instead.
- Widget types added after this feature are drawn on shared pages by the standard widget renderer.
  Server-side renders (reports and SVG snapshots) draw them as line charts when they have saved
  queries, and otherwise as a message pointing to the dashboard, until `render.ts` learns them.
- Rate limits are per server instance.
