# Status pages

Status pages tell customers and teammates what is working. A page lists **components**. Each one
takes its state from Opsvorn monitors, from another company's status page (a **third-party
component**), or is set by hand through incidents. Components can be grouped. **Internal**
components are shown only to your team. Published **incidents** and announced **maintenance**
appear on the page, and **subscribers** hear about them by email, SMS, webhook, Slack or RSS. A
page can be public, password protected, limited to signed-in teammates or limited to an IP
allowlist. It can be **branded**, **translated** and served on a **custom domain** with automatic
TLS. **Embeds**, a floating **widget**, **badges** and a **Statuspage.io-compatible API** put the
status on other sites and tools. **Analytics** count views, visitors and API calls without cookies.

| Piece | Where |
| --- | --- |
| Types, defaults, locales and strings, shared with the web UI as `@shared/statuspages` | `apps/server/src/shared/statuspages.ts` |
| Admin and public page API, Caddy `ask` endpoint, monitor badges | `apps/server/src/api/statuspages.ts` |
| Subscribers, deliveries, maintenance notices, compat API, feeds, page badges, widget, embed, one-click unsubscribe, custom-domain routes | `apps/server/src/api/subscribers.ts` |
| What a page shows: component state, 90-day bars, incidents, maintenance, history, response times | `apps/server/src/statuspages/public.ts`, `state.ts`, `windows.ts` |
| Who may see a page (password, team only, IP allowlist), private-address guard | `statuspages/access.ts`, `cidr.ts` |
| Subscriber events from incident updates, matching subscribers | `statuspages/events.ts` |
| Maintenance notices (scheduled, reminder, started, completed) | `statuspages/maintenance.ts` |
| The delivery worker: email, SMS, webhook and Slack with retries | `statuspages/delivery.ts` |
| Custom domains and DNS verification | `statuspages/domains.ts`, `pages.ts` |
| Third-party components | `statuspages/external.ts` |
| Statuspage.io-compatible JSON, RSS and Atom, widget and embed HTML | `statuspages/compat.ts`, `feeds.ts`, `widget.ts` |
| Analytics | `statuspages/analytics.ts` |
| Background loops | `statuspages/runtime.ts` |
| Tables | `apps/server/src/db/schema.ts` (see [Data model](#data-model)) |
| Web UI: list and editor (`/status-pages`), public page (`/status/:slug`) | `apps/web/src/pages/statuspages/` |
| Tests | `apps/server/test/statuspage.test.ts`, `statuspage-subscribers.test.ts`, `statuspage-units.test.ts` |
| Demo and dev data | `apps/server/scripts/demo-statuspage.ts`, `scripts/dev-statuspage.ts` |

## Setting up a page

1. Open **Status pages** in the sidebar and choose **New status page**. Give it a title and a
   slug. The page lives at `/status/<slug>`.
2. On the **Page** tab, add components. **Add monitors as components** creates one component per
   monitor. You can also add a component and pick several monitors for it, or point it at a
   third-party page. Put components in groups by typing a group name; the page shows groups in the
   order their first component appears.
3. On **Appearance**, set the logo, brand color, color scheme and links, and choose what to show
   (uptime bars, response time charts, unannounced maintenance).
4. On **Access and domain**, choose who can see the page and, optionally, a custom domain.
5. **Save changes**. The **Subscribers**, **Maintenance**, **Embeds and API** and **Analytics**
   tabs open once the page has been saved.

Admins can change pages. Viewers and above see the list and can open the editor read-only, without
the Subscribers, Maintenance and Analytics tabs.

## Concepts

### Component state

| State | From monitors | From incidents (impact) |
| --- | --- | --- |
| Operational | All live monitors up | None |
| Degraded performance | Any monitor degraded | Minor |
| Partial outage | Some, not all, monitors down | Major |
| Major outage | All live monitors down | Critical |
| Under maintenance | All live monitors in maintenance | (a maintenance window covering the component) |

- Paused and pending monitors are ignored. A component whose monitors are all paused or pending
  has no state yet and is left out of the overall status.
- A component without monitors is operational unless an incident or maintenance says otherwise.
- An open incident published to the page raises every component it names to at least its impact.
  A maintenance window in progress raises the components it covers to at least "Under
  maintenance". The worse state always wins.
- The **overall status** is the worst component state, also raised by open incidents and by
  maintenance in progress that names no components.
- The **uptime bars** cover 90 days per component, from `monitor_daily_stats` of its monitors.
  Days with incidents carry a marker that lists them.

### Groups and order

Components keep the order of the editor. A group shows its worst state and can be collapsed.
Components without a group are listed on their own.

### Internal components

A component with the audience **Internal: signed-in team only** is shown to:

- people signed in to Opsvorn (any role),
- visitors on an **IP allowlist** page, who are treated as being on the company network,
- visitors of a **Team only** page, who are signed in,
- internal subscribers, in their notifications.

Everyone else never sees the component, its name, its uptime or the incidents and maintenance
that only touch internal components. Incidents that touch both kinds show only the public ones.
Signed-in users can add `?audience=public` to preview the public view.

### Third-party components

A component can mirror a component on another company's Statuspage-compatible page, for example
`https://www.githubstatus.com`. Opsvorn reads `/api/v2/summary.json` from it every 60 seconds (10 s
timeout, 2 MB cap, at most 50 pages per run). Pick the component by name, or leave it empty to use
the page's overall status. The editor previews the page's components as you type
(`GET /status-pages/:id/external/preview?url=`). When a read fails, the component keeps its last
known state and the error shows in the editor; a component name that no longer exists shows as
unknown. Another Opsvorn page works too: use its `/status/<slug>` address. Third-party components
have no uptime history, so they show no bars.

### Incidents

Incidents come from [Incidents](incidents.md). An incident appears on a page when it is published
to it (its `statusPageId`) and is not private. The page shows open incidents
at the top with their updates, past incidents from the last 14 days, and a paged **history**
(`?view=history`, 20 per page). Each incident has a permalink (`?incident=<id>`). The public title
and the components it affects are set on the incident.

### Maintenance

Maintenance windows come from the maintenance area. A page shows a window in two ways:

- **Announced**: an admin adds the window on the page's **Maintenance** tab, with an optional
  public title, description and component list. Announced windows show from 30 days before they
  start and are announced to subscribers: when scheduled, a reminder before the start (60 minutes
  by default, up to 7 days, or none), when they start and when they complete. Each notice can be
  turned off.
- **Unannounced**: with **Show unannounced maintenance** on, windows that cover the page's
  monitors show from 14 days before they start, but nobody is notified.

A window's components default to those whose monitors it covers. Recurring windows show their
current or next occurrence. Subscribers hear about the first occurrence after the announcement
only, unless **Every occurrence** is on; later occurrences still show on the page. Completed
one-off windows stay listed for 14 days.

## Access

| Mode | Who can see the page | Denied visitors get |
| --- | --- | --- |
| Public | Everyone | |
| Password | Anyone with the shared password | 401 and a password form |
| Team only (`sso`) | People signed in to Opsvorn, with password or SSO | 401 and a sign-in link |
| IP allowlist (`ip`) | Visitors from listed IPv4 or IPv6 addresses and CIDRs (200 max) | 403 |

- **Password**: unlocking sets a signed cookie for that page, valid for 7 days. Changing the
  password signs everyone out. Unlocking is limited to 10 attempts per 15 minutes per IP and page.
  Signed-in teammates skip the form.
- **IP allowlist**: these visitors also see internal components. Behind a proxy, Opsvorn takes the
  client address from `X-Forwarded-For`; see [Known limitations](#known-limitations).
- **Unpublished pages** answer 404 to visitors. Signed-in teammates can still open them.
- Everything public about a page follows the same rules: the JSON API, feeds, badges, the embed
  and the subscribe endpoints. The widget and the monitor badges only work for public pages.
- Signed-in teammates see a bar above the page that switches between the internal and the public
  view and links to the editor.

## Appearance and language

- **Brand**: logo and favicon URLs, a brand color for buttons, links and the accent line, a color
  scheme (dark, light or match the visitor), a homepage link and a support link (URL or
  `mailto:`). **Hide "Powered by Opsvorn"** removes the footer link.
- **Display**: 90-day uptime bars, response time charts (24 hours, 7, 30 or 90 days) and
  unannounced maintenance.
- **Custom CSS** (20,000 characters) is added to the public page. Admins write it, so it is
  trusted; see [Known limitations](#known-limitations).
- **Language**: English, Spanish, French, German or Portuguese. Visitors can switch with the
  language menu or `?lang=`. Every visible string can be overridden per page, for example to say
  "Systems normal" instead of "All systems operational". Notifications use the subscriber's
  language.

## Subscribers

Visitors subscribe with **Subscribe to updates**. Each page chooses its channels:

| Channel | Default | Confirmation | Notes |
| --- | --- | --- | --- |
| Email | On | Double opt-in link | Needs SMTP in **Settings → Delivery** |
| SMS | Off | Double opt-in link | E.164 numbers; needs Twilio in **Settings → Delivery**; 320 characters max |
| Webhook | On | None | Signed JSON; shows a signing secret once |
| Slack | On | None | An incoming webhook URL (`https://hooks.slack.com/…`) |
| RSS and Atom | On | None | Feed links; turning RSS off removes the feeds |

- Subscribers pick components or take all of them. They only hear about events that touch a
  component they picked. Events without components, such as a page-wide incident, go to everyone.
- For email and SMS, the subscribe response is the same whether or not the address was already
  subscribed, so the form can't be used to find out who subscribes. Pending addresses get the
  confirmation again at most every 5 minutes. Subscribing is limited to 10 requests per 10
  minutes per IP and page.
- Webhook and Slack targets from the public form that point to private, loopback or link-local
  addresses are refused, when subscribing and again before every send. The request then connects
  only to the addresses that were checked, so a DNS answer that changes in between (DNS
  rebinding) can't reach an internal service. Admins can add internal targets.
- Every message carries a **manage link** (`?manage=<token>`), where subscribers change their
  components and language, unsubscribe or subscribe again. Emails also carry
  `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058), so mail
  clients can unsubscribe with one click.
- Each subscriber gets at most **20 notifications an hour** by default (1 to 1,000 per page).
  Later ones in the same hour are skipped and logged.

### Admin tools

The **Subscribers** tab lists subscribers with filters and counts by channel and status. Admins
can:

- **Add** a subscriber. Email and SMS still get a confirmation unless **Skip confirmation** is
  checked. **Internal** subscribers hear about internal components too.
- **Import** a CSV and **export** all subscribers as CSV. Imports accept `type,target,components`
  with an optional header, or one email address per line. Components are names or IDs separated
  by `;` or `|`. Try it first with **Dry run**. Existing subscribers are skipped.
- **Resend** a confirmation, **unsubscribe**, **delete**, or send a **test notification** to all
  subscribers or chosen ones.
- Follow every message in the **Delivery log**, with its attempts, the HTTP status, the error,
  and **Retry** for failed ones.

### Delivery

Incident updates become subscriber **events** within about a second. A loop every 15 seconds
catches anything missed, such as updates written by another instance. Updates older than 24 hours
are recorded without notifying anyone, so restoring
a backup doesn't spam subscribers. The delivery worker sends 50 messages per batch, 8 at a time:

- Failed sends are retried after 30 seconds, 2 minutes and 10 minutes, so 4 attempts in all.
- A subscriber is disabled after 10 failed messages in a row. **Reactivate** it from the list.
- An HTTP 410 (or 404 from Slack) and a Twilio "unsubscribed" error (21610, the recipient sent
  STOP) unsubscribe the target at once.
- HTTP requests time out after 10 seconds and don't follow redirects.
- Without SMTP or Twilio, emails and texts are logged as **skipped** ("Set up delivery in Settings
  → Delivery") instead of failing.

### Webhooks

Webhooks are `POST` requests with a JSON body:

```json
{
  "meta": {
    "unsubscribe": "https://opsvorn.example.com/status/acme/unsubscribe?token=…",
    "generated_at": "2026-12-14T09:12:03.120Z",
    "event": "incident.updated",
    "event_id": "6d1c…"
  },
  "page": {
    "id": "0b6f…",
    "name": "Acme Status",
    "url": "https://status.acme.com/",
    "status_indicator": "critical",
    "status_description": "Major System Outage"
  },
  "incident": { "id": "…", "name": "Card payments failing", "status": "identified", "impact": "critical", "incident_updates": [], "components": [] }
}
```

- `incident` has the Atlassian Statuspage incident shape, so existing Statuspage webhook consumers
  work. Maintenance events send the maintenance as `incident` with `scheduled_for` and
  `scheduled_until`, the way Statuspage does. Test messages send `test: { message }` instead.
- `event` is one of `incident.created`, `incident.updated`, `incident.resolved`,
  `maintenance.scheduled`, `maintenance.reminder`, `maintenance.started`,
  `maintenance.completed` or `test`.
- Headers: `x-opsvorn-event`, `x-opsvorn-delivery` (the delivery ID), `x-opsvorn-timestamp` (Unix
  seconds) and `x-opsvorn-signature`. The user agent is `Opsvorn-StatusPage/1`.

The signature is `sha256=` followed by the hex HMAC-SHA256 of `<timestamp>.<raw body>` with the
signing secret. Verify it against the raw body, before parsing:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyOpsvorn(headers, rawBody, secret) {
  const ts = headers['x-opsvorn-timestamp'];
  const got = Buffer.from(headers['x-opsvorn-signature'] ?? '');
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // replayed or late
  const want = Buffer.from(`sha256=${createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex')}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
```

Answer with any 2xx status within 10 seconds. Answer 410 to unsubscribe.

## Custom domains

A page can answer on its own hostname, such as `status.acme.com`:

1. Enter the domain on **Access and domain** and save.
2. Create two DNS records. The tab shows both with copy buttons:

   | Type | Name | Value |
   | --- | --- | --- |
   | CNAME | `status.acme.com` | Your Opsvorn address, such as `opsvorn.example.com` |
   | TXT | `_opsvorn-challenge.status.acme.com` | `opsvorn-verify=<token>` |

3. Choose **Verify**, or wait: Opsvorn checks pending domains every 5 minutes and failed ones every
   hour. The TXT record proves ownership; the CNAME brings the traffic.

Keep the TXT record in place: Opsvorn checks verified domains again every 6 hours. When the record
is missing or has another value, the domain keeps answering for 72 hours while the tab shows a
warning with the deadline, and Opsvorn checks hourly. If the record isn't back by then, the domain
stops answering until it is verified again. Failed lookups (a DNS outage) don't count against
the domain. `localhost` and Opsvorn's own hostname can't be used, and a domain can belong to one
page only.

On a verified domain, `/` serves the page and the short paths work: `/api/v2/summary.json`,
`/history.rss`, `/history.atom`, `/badge.svg`, `/widget.js` and `/embed`.

### HTTPS

Organizations on opsvorn.com are done here: Opsvorn gets a certificate for a verified domain on the
first visit and renews it. The rest of this section is for people who run the server themselves.

### TLS with Caddy

Caddy can fetch certificates on demand for every verified domain. Opsvorn answers Caddy's `ask`
check at `/api/v1/public/status-domains/allowed?domain=` with 200 for verified domains and 404
otherwise, so nobody can make Caddy request certificates for other names:

```caddyfile
{
  on_demand_tls {
    ask http://127.0.0.1:3000/api/v1/public/status-domains/allowed
  }
}

opsvorn.example.com {
  reverse_proxy 127.0.0.1:3000
}

https:// {
  tls {
    on_demand
  }
  reverse_proxy 127.0.0.1:3000
}
```

### nginx

With certificates managed elsewhere (for example certbot per domain), pass the `Host` header and
the client address through:

```nginx
server {
  listen 443 ssl;
  server_name status.acme.com;
  ssl_certificate     /etc/letsencrypt/live/status.acme.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/status.acme.com/privkey.pem;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

## Embeds, widget and badges

The **Embeds and API** tab builds each snippet with a live preview.

- **Embedded status**: a small, server-rendered summary for an `<iframe>`, without JavaScript. It
  can be framed by any site and refreshes every 60 seconds.

  ```html
  <iframe src="https://opsvorn.example.com/status-embed/acme?theme=dark" width="560" height="360" style="border:0"></iframe>
  ```

  `theme=dark` switches to dark colors. `compact=1` fits it on one line (about 50 px high), led by
  the newest open incident.
- **Status widget**: a script that shows a small floating notice on your site while something is
  wrong, and nothing otherwise. It reads the page's `summary.json`. A dismissed notice stays
  hidden for the rest of the browser session unless the status changes.

  ```html
  <script src="https://opsvorn.example.com/status-widget/acme.js" async
          data-position="bottom-right" data-theme="auto" data-always="false" data-interval="60"></script>
  ```

  `data-position` is `bottom-right`, `bottom-left`, `top-right` or `top-left`. `data-always="true"`
  keeps it visible when all is well. `data-interval` is in seconds, 30 at least.
- **Badges** are SVG images for READMEs and dashboards:

  | Badge | URL |
  | --- | --- |
  | Page status | `/status/acme/badge.svg` |
  | One component | `/status/acme/badge.svg?component=Checkout` (name or ID) |
  | Uptime | `/status/acme/badge.svg?style=uptime&days=30` (1 to 90 days) |
  | Custom label | add `&label=Payments` |
  | One monitor | `/api/v1/badge/<monitor id>/status.svg` and `/uptime.svg?days=30` |

  Monitor badges only work for monitors that are on a published, public page as a public
  component.

## Statuspage.io-compatible API

Every page serves the read-only JSON of Atlassian Statuspage's public API, with `CORS: *`, so
existing clients, aggregators and widgets work without changes:

```text
/status/<slug>/api/v2/summary.json
/status/<slug>/api/v2/status.json
/status/<slug>/api/v2/components.json
/status/<slug>/api/v2/incidents.json
/status/<slug>/api/v2/incidents/unresolved.json
/status/<slug>/api/v2/scheduled-maintenances.json
/status/<slug>/api/v2/scheduled-maintenances/upcoming.json
/status/<slug>/api/v2/scheduled-maintenances/active.json
```

Components use Statuspage's status names (`operational`, `degraded_performance`,
`partial_outage`, `major_outage`, `under_maintenance`), and the page indicator is `none`, `minor`,
`major`, `critical` or `maintenance`. On a custom domain the same paths work without
`/status/<slug>`. This is also how one Opsvorn page can show another as a third-party component.

**Feeds**: `/status/<slug>/history.rss` and `/history.atom` list the latest 50 incidents and the
page's current and upcoming maintenance. They return 404 when the page turns RSS off.

## Analytics

The **Analytics** tab shows views, unique visitors, API requests (including feeds, badges and
embeds), new subscriptions and unsubscribes per day, and the top 50 referrers, for 1 to 365 days
(30 by default).

- No cookies are set. A visitor is a salted hash of the day, IP address and user agent, so the
  same person counts once per day and can't be followed across days.
- Signed-in teammates aren't counted.
- Views are limited to 120 per minute per IP. Counters are kept in memory and written every 30
  seconds, with up to 5,000 distinct visitors per page between writes.
- Daily totals are kept for 400 days. Visitor hashes are deleted after 2 days.

## API reference

All admin endpoints live under `/api/v1` and need an **admin** session cookie or API key, except
the two marked as viewer. Requests follow the [API conventions](ARCHITECTURE.md#api-conventions).

```sh
export OPSVORN=https://opsvorn.example.com/api/v1 KEY=vgl_…

# Create a page with one component per monitor
curl -sS -X POST "$OPSVORN/status-pages" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "slug": "acme", "title": "Acme Status",
  "components": [
    { "name": "Checkout", "group": "Shop", "monitorIds": ["<monitor id>"] },
    { "name": "Stripe", "group": "Payments", "external": { "url": "https://status.stripe.com", "componentName": "API" } },
    { "name": "Postgres primary", "audience": "internal", "monitorIds": ["<monitor id>"] }
  ],
  "theme": { "brandColor": "#4f46e5", "mode": "auto" },
  "subscriptions": { "sms": true }
}'

# Import subscribers
curl -sS -X POST "$OPSVORN/status-pages/<page id>/subscribers/import" -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"csv": "type,target,components\nemail,ana@example.com,Checkout", "dryRun": true}'
```

### Pages

| Endpoint | Purpose |
| --- | --- |
| `GET /status-pages` (viewer) | All pages with their open incident and active subscriber counts |
| `GET /status-pages/:id` (viewer) | One page with its URL and domain instructions |
| `POST /status-pages` | Create a page |
| `PUT /status-pages/:id` | Update a page. The optional settings, from `access` on, are kept when left out |
| `DELETE /status-pages/:id` | Delete a page and its subscribers |
| `POST /status-pages/:id/domain/verify` | Check the domain's TXT record now |
| `GET /status-pages/:id/analytics?days=30` | Daily analytics and referrers |
| `GET /status-pages/:id/external/preview?url=` | Read a third-party page's components |

The page body has `slug`, `title`, `description`, `published`, `components` (`id`, `name`,
`description`, `monitorIds`, `group`, `audience`, `external`), `footer`, `access`,
`accessPassword`, `ipAllowlist`, `customDomain`, `theme` (`logoUrl`, `faviconUrl`, `brandColor`,
`mode`, `customCss`, `hideBranding`, `homepageUrl`, `supportUrl`), `locale`, `strings`,
`subscriptions` (`email`, `sms`, `webhook`, `slack`, `rss`, `maxPerHour`) and `options`
(`showUptime`, `showResponseTime`, `autoMaintenance`). Responses never contain the password hash
or the domain token; `hasPassword` says whether a password is set.

### Subscribers, deliveries and maintenance

| Endpoint | Purpose |
| --- | --- |
| `GET /status-pages/:id/subscribers?type=&status=&q=&limit=&offset=` | `{ subscribers, total, counts: { byStatus, byType } }` |
| `POST /status-pages/:id/subscribers` | Add one: `type`, `target`, `componentIds`, `internal`, `locale`, `skipConfirmation`. Webhooks return their `secret` once |
| `PATCH /status-pages/:id/subscribers/:sid` | Change `componentIds`, `internal`, `locale` or `status` |
| `DELETE /status-pages/:id/subscribers/:sid` | Delete one |
| `POST /status-pages/:id/subscribers/:sid/resend` | Send the confirmation again |
| `POST /status-pages/:id/subscribers/test` | Send a test notification, optionally to `subscriberIds` only |
| `POST /status-pages/:id/subscribers/import` | `csv`, `dryRun`, `skipConfirmation`, `internal` (10,000 rows, 5 MB) |
| `GET /status-pages/:id/subscribers/export.csv` | All subscribers as CSV |
| `GET /status-pages/:id/deliveries` | The delivery log and counts for the last 7 days |
| `POST /status-pages/:id/deliveries/:did/retry` | Retry a failed delivery |
| `GET /status-pages/:id/events` | Events and how many subscribers each reached |
| `GET /status-pages/:id/maintenance` | Windows that can be announced, and those that are |
| `PUT /status-pages/:id/maintenance/:mid` | Announce a window: `title`, `description`, `componentIds`, `notifySchedule`, `notifyBeforeMinutes`, `notifyStart`, `notifyEnd`, `notifyEveryOccurrence` (recurring windows) |
| `DELETE /status-pages/:id/maintenance/:mid` | Stop announcing it |

### Public endpoints

These need no account. Page rules (access, published) apply to each of them.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/public/status-pages/:slug` | Everything the page shows. Cached for 15 seconds |
| `POST /api/v1/public/status-pages/:slug/unlock` | `{ password }` for password pages |
| `GET /api/v1/public/status-pages/:slug/history?page=` | Incident history, 20 per page |
| `GET /api/v1/public/status-pages/:slug/incidents/:incidentId` | One incident |
| `GET /api/v1/public/status-pages/:slug/metrics?component=&range=24h` | A component's response times (`24h`, `7d`, `30d`, `90d`) |
| `POST /api/v1/public/status-pages/:slug/view` | Count a page view |
| `POST /api/v1/public/status-pages/:slug/subscribe` | `type`, `target`, `componentIds`, `locale` |
| `POST /api/v1/public/subscriptions/confirm` | `{ token }` from the confirmation link |
| `GET`, `PUT /api/v1/public/subscriptions/:token` | Read or change a subscription (`componentIds`, `locale`) |
| `POST /api/v1/public/subscriptions/:token/unsubscribe`, `/resubscribe` | Leave or come back |
| `POST /status/:slug/unsubscribe?token=` | One-click unsubscribe (RFC 8058). `GET` opens the manage page |
| `GET /api/v1/public/status-domains/allowed?domain=` | Caddy's on-demand TLS check |

The public page understands these query parameters: `?incident=<id>`, `?view=history&page=2`,
`?confirm=<token>`, `?manage=<token>`, `?lang=de` and `?audience=public`.

## Web UI

- **Status pages** (`/status-pages`): every page with its access, domain, components, monitors,
  active subscribers and open incidents, and links to edit or open it.
- **Editor** (`/status-pages/:id?tab=…`):
  - **Page**: title, slug, description, footer, components and groups, with a live preview.
  - **Appearance**: brand, display options, custom CSS and language, with a dark and light preview.
  - **Access and domain**: access mode, password, IP allowlist and the custom domain steps.
  - **Subscribers**: channels, the hourly cap, the subscriber list, add, import, export, test, and
    the delivery log.
  - **Maintenance**: upcoming windows to announce, with their notices.
  - **Embeds and API**: embed, widget and badge builders, API and feed URLs.
  - **Analytics**: traffic charts, totals and referrers.
- **Public page** (`/status/:slug`): overall status, components with bars and response times,
  open incidents, maintenance, past incidents, history, incident pages, the subscribe dialog, the
  manage page, the password form and the language menu. It follows the visitor's color scheme and
  works without signing in.

## Data model

| Table | Holds |
| --- | --- |
| `status_pages` | The page with its components (JSON), access, password hash, IP allowlist, domain and its verification, theme, locale, string overrides, subscription and display options |
| `status_page_subscribers` | One row per page, channel and target: status (`pending`, `active`, `unsubscribed`, `disabled`), components, locale, internal flag, token, webhook secret, source and failure count |
| `status_page_events` | What subscribers are told about: incident updates, maintenance milestones and tests, unique per page and dedup key |
| `status_page_deliveries` | The outbox: one row per event and subscriber with status, attempts, next attempt, HTTP status and error |
| `status_page_maintenance` | Announced maintenance windows with their public wording, components and notices |
| `status_page_daily_stats` | Views, visitors, API requests, subscriptions, unsubscribes and referrers per page and day |
| `status_page_visitors` | Salted visitor hashes per page and day, for unique counts |
| `status_page_external` | The last read of each third-party page |

Subscriber tokens are the only credential in manage and unsubscribe links. Webhook secrets are
stored so Opsvorn can sign, and are never returned after creation.

## Dev data

```sh
pnpm build   # once, so the server can serve the web UI
PORT=4032 pnpm --filter @opsvorn/server exec tsx scripts/dev-statuspage.ts
```

This starts Opsvorn on an in-memory database with Acme Status set up the way `pnpm demo` has it
(`scripts/demo-statuspage.ts`): grouped components with 90 days of history, a Stripe mirror and
internal infrastructure, five incidents (card payments are failing right now), a completed
failover drill and tomorrow's Redis upgrade, 46 subscribers in five languages with their delivery
history, 90 days of analytics and a verified custom domain, `status.acme.test` (map it to
`127.0.0.1` in `/etc/hosts`). A second page, `/status/partners`, is password protected
(`partners-only`). A small local server plays Acme's site, Stripe's status page and the webhook
and Slack receivers. Sign in as `dev@example.com` / `opsvorn-dev-pass`. The banner prints a
subscriber's manage link.

## Limits

| Limit | Value |
| --- | --- |
| Components | 100 per page, 200 monitors each |
| Slug | 1 to 60 lowercase letters, digits and dashes; `api`, `admin`, `new` and `edit` are reserved |
| Description, footer | 5,000 and 2,000 characters |
| Custom CSS | 20,000 characters |
| String overrides | 500 characters each |
| IP allowlist | 200 entries |
| Password | 4 to 200 characters |
| Notifications | 20 per subscriber per hour by default, 1 to 1,000 |
| Import | 10,000 rows, 5 MB |
| Maintenance reminder | Up to 7 days before the start |
| Subscribe | 10 per 10 minutes per IP and page |
| Unlock | 10 per 15 minutes per IP and page |
| Subscription links | 60 requests per minute per IP |
| Page views | 120 per minute per IP |
| Third-party pages | Polled every 60 s; 10 s timeout; 2 MB |
| History | 20 incidents per page; feeds list 50 |
| Analytics | 1 to 365 days; daily totals kept 400 days |

## Known limitations

- **The address bar shows `/status/<slug>` on a custom domain.** `/` serves the page and then
  rewrites the path in the browser.
- **The client IP comes from `X-Forwarded-For`.** Opsvorn trusts the proxy header, which IP
  allowlists, rate limits and analytics rely on. Run Opsvorn behind a proxy that sets it, and don't
  expose the port directly.
- **Imported webhook subscribers can't see their signing secret.** Add webhooks from the
  Subscribers tab or the subscribe dialog when the receiver verifies signatures.
- **Webhooks show the incident as it is when sent**, not as it was when the update was posted.
  Retried deliveries can include later updates.
- **Unique visitors are counted per day.** The total over a range adds up daily uniques.
- **Custom CSS is trusted.** It can restyle or hide anything on the page.
- **Third-party components have no uptime history.**
- **Delivery in the demo**: the demo has no SMTP or Twilio, so new emails and texts are skipped
  while the seeded history shows them as sent.
