# Search and navigation

Opsvorn has one search box for everything: monitors, services, people, incidents, dashboards, logs and
the rest. It also covers synthetic test suites, maintenance windows, detection rules and security
signals, vulnerabilities (by CVE or advisory id), catalog entities, databases, cloud accounts, data
jobs and datasets, pipelines, Kubernetes clusters, code repositories, network devices, cloud resources
(by name, ARN or alias) and fleet agents. Press **⌘K** (Ctrl K on Windows and Linux) or **/** on any page. The same palette runs
commands ("Create monitor", "Toggle theme", "Acknowledge my alerts"), and `/search` shows full results
along with your favorites, recent pages, saved views and, for admins, search analytics.

This page covers how to use it and how a team plugs its own entities, commands and shortcuts in.

- [Using search](#using-search)
- [Adding your entities to search (server)](#adding-your-entities-to-search-server)
- [Commands, shortcuts and icons (web)](#commands-shortcuts-and-icons-web)
- [Favorites and saved views on your pages](#favorites-and-saved-views-on-your-pages)
- [How it works](#how-it-works)
- [API](#api)
- [Getting-started checklist](#getting-started-checklist)

## Using search

### Prefixes

A leading character narrows the search to one kind of result. The palette shows these as you type.

| Prefix | Searches | Example |
|---|---|---|
| `@` | People and teams | `@grace`, `@payments` |
| `#` | Services (catalog and APM) | `#checkout` |
| `!` | Incidents and alerts | `!stripe`, `!INC-12` |
| `>` | Commands only | `> theme`, `> create monitor` |
| `?` | Help: prefixes, qualifiers and shortcuts | `?` |

### Qualifiers

Qualifiers can go anywhere in the query and combine with a prefix.

| Qualifier | Meaning | Example |
|---|---|---|
| `type:<type>` or `in:<type>` | Only these types. Separate several with commas. Accepts plurals and aliases (`monitors`, `svc`, `people`, `oncall`, `policies`, `status-pages`, `devices`, `switch`, `resource`, `agents`, `collectors`…). | `type:monitor cdn`, `in:svc,monitors cart` |
| `team:<handle>` | Only results owned by a team. `team:mine` means your teams. | `team:payments`, `team:mine refunds` |
| `is:fav` | Only your favorites (also `is:starred`). | `is:fav checkout` |
| `status:<state>` or `state:<state>` | Only results whose status badge is one of these states. Separate several with commas. Synonyms work: `failing` is down, `healthy` is up (or healthy for fleet agents), `unhealthy` is down or unhealthy, `offline` is down or disconnected, `warning` is warning or degraded, `firing` is triggered, `closed` is resolved, `disabled` is paused. | `status:down,degraded`, `status:triggered db` |
| `is:<state>` | The same for one known state. `is:open` means active or stable incidents, triggered or acknowledged alerts and open errors. | `is:open checkout`, `is:paused` |

A short phrase made of a state and a kind of result, with optional filler words, is read as those
two filters: `down monitors`, `show me monitors that are down`, `alerts firing`, `open incidents`,
`open signals`, `critical vulnerabilities`, `failed jobs`, `disabled pipelines`, `down devices`,
`unhealthy agents`.
The state must be one that kind has (monitors can be down, services can't), so `checkout is down`
or `down services` are still searched as text.

Any other `word:value` (for example `level:error` in a log query) is left in the text and searched
as typed.

### Exact matches

Some query shapes jump straight to one thing and show above the regular results:

| You paste | You get |
|---|---|
| A trace id (32 hex), span id (16 hex) or W3C `traceparent` | The trace in APM |
| A request id (`req_…`, or a long opaque id) | Logs that mention it |
| A UUID | Whatever entity has that id (monitor, service, user, alert…) |
| An IP address or host name | The host, and the monitors that check it |
| `INC-42`, `inc42` or `#42` | Incident 42 (if you may see it) |
| `alert 17` | Alert 17 |
| A URL | Monitors that check it (or a shortcut to create one), or the in-app page it points to |
| An email address | That person, with whether they're on call |

Natural-language phrases also work: "errors last 2h in checkout" suggests a log search, "slow requests
in payments" the trace explorer, "last 4h" changes the time range of the current page and a question
goes to the assistant.

### Ranking

Results are ranked by how well they match (all words must match; titles count more than tags and
descriptions), then nudged by personal signals: your favorites, pages you opened recently, entities
owned by your teams, and freshness. An active incident ranks above a resolved one. Add `explain=1` to
the API call to see why each result ranked where it did.

### Keyboard shortcuts

Press **?** for the full list, which includes every shortcut registered by other pages.

| Keys | Action |
|---|---|
| ⌘K / Ctrl K, or / | Open the palette |
| ⌘⇧K / Ctrl Shift K | Open the palette in command mode |
| ↑ ↓ (or Ctrl N / Ctrl P), Page Up / Page Down, Enter | Move and open; ⌘Enter / Ctrl Enter opens in a new tab |
| Escape | Close the palette, or go back from a nested command list (so does Backspace on an empty query) |
| ? | Keyboard shortcuts |
| g then h, m, y, i, t, l, a, x, d, n, o, c, p, s, e | Go to Overview, Monitors, Synthetics, Incidents, Alerts, Logs, APM, Metrics, Dashboards, Notebooks, On-call, Schedules, Escalation policies, Services, Errors |
| g f, g r | Favorites, Recently viewed |

Sequences only fire when you aren't typing in a field.

### Favorites, recent pages and saved views

- **Favorites.** Star a page with the star in its header or the "Star this page" command. Favorites
  show first when the palette opens empty, carry a star and rank higher in results, and are listed
  (and can be renamed and reordered) under Search → Favorites. `g f` goes there.
- **Recent pages.** Opsvorn remembers the pages you open (filters included), so the palette can offer
  them before you type. Clear them from Search → Recent or with the "Clear recently viewed" command.
- **Saved views.** A saved view is a named URL for a list page (monitors, logs, incidents…), with its
  filters. Keep it private, share it with your teams, or share it with everyone. Pages that support
  views have a Views menu in their header; all views are under Search → Saved views and in search
  results.
- **My teams.** If your organization has no team directory, pick your own teams on the Search page.
  They drive `team:mine` and "my team first" ranking.

## Adding your entities to search (server)

Search on the server is a registry of **providers**, one per entity type. A provider either feeds the
in-process index (fast, used for most types) or answers queries directly. Register yours at module
load in your area's code, then import that module from your area's setup.

```ts
import { sql } from 'drizzle-orm';
import { countToken, ownersFromTags, registerSearchProvider, tableProvider, textWhere } from '../search';
import { runbooks } from '../db/schema';

registerSearchProvider(
  tableProvider({
    type: 'runbook',            // unique; also usable as `type:runbook`
    label: 'Runbooks',          // group heading and facet
    icon: 'book-open',          // a Lucide icon name (see "icons" below for new ones)
    weight: 0.9,                // relative to other types (monitors 1.05, services 1.1)
    description: 'Step-by-step guides for responders',
    changeToken: countToken('runbooks'), // a deleted row disappears at the next refresh
    // Rows for the index (`since` set: only rows changed after it) or a direct query (`words` set).
    load: (ctx, { since, words, limit }) =>
      ctx.db
        .select()
        .from(runbooks)
        .where(
          sql.join(
            [
              since ? sql`${runbooks.updatedAt} > ${since.toISOString()}::timestamptz` : sql`true`,
              textWhere(words, [runbooks.title, runbooks.body]) ?? sql`true`,
            ],
            sql` and `,
          ),
        )
        .limit(limit),
    toDocs: (_ctx, rows) =>
      rows.map((r) => ({
        id: r.id,
        title: r.title,
        subtitle: r.service ?? undefined,
        url: `/runbooks/${r.id}`,
        keywords: r.tags,                       // extra searchable text, weighted below the title
        owners: ownersFromTags(r.tags),         // team handles, for team: filters and ranking
        updatedAt: r.updatedAt,
      })),
  }),
);
```

Useful fields on a provider (all optional except `type`, `label`, `icon` and `search` or `documents`):

| Field | Purpose |
|---|---|
| `minRole` | Users below this role never see the type (for example `admin` for integrations). |
| `incremental: false` | Always reload in full (for small tables or rows without an `updatedAt`). |
| `changeToken(ctx)` | A cheap fingerprint (use `countToken('table')`); when it changes, the next refresh reloads in full, so deletions disappear in seconds instead of at the next full sweep. |
| `fullEvery` | Seconds between full reloads (default 120). |
| `maxDocs` | Most documents in the index for this type (default 10 000). Past it the index is partial and the provider is also queried directly. |
| `visible(ctx, user, ids)` | Required when documents set `restricted: true` (private incidents…): returns the ids the user may see. |

On each document, `acl: { users, teams }` limits who sees it (team-shared documents are also visible
to admins), `badges` add status pills (`{ label: 'Down', tone: 'error' }`) and `boost` nudges
ranking within ±0.2.

A provider without `documents` (written by hand instead of with `tableProvider`) is queried directly
on every search with a 1.5-second budget; if it fails or times out its type is listed in `partial`
and the other results still come back.

**Faster updates.** The index refreshes every 5 seconds. To make a change show up immediately, call
`upsertSearchDocs(ctx, 'runbook', [doc])` after a write and `removeFromSearchIndex(ctx, 'runbook', id)`
after a delete.

**Exact-match shapes.** For an id format of your own, register a matcher. Matchers run before regular
search, must be cheap to test, and check permissions themselves:

```ts
registerSearchMatcher({
  id: 'deploy-id',
  test: (q) => /^dep_[a-z0-9]{12}$/i.test(q),
  resolve: async (ctx, q, user) => {
    const d = await findDeploy(ctx, q);
    return d ? [{ id: d.id, type: 'deploy', title: `Deploy ${d.version}`, url: `/deploys/${d.id}`, score: 1 }] : [];
  },
});
```

**Teams.** Team handles come from `team:<handle>` tags on monitors, dashboards and incidents, the
service catalog and each person's own team list. A real team directory replaces this with
`setSearchTeamSource({ teamsOf(ctx, userId), listTeams(ctx) })`; when a `teams` and `team_members`
table exist the default source already uses them, and the "My teams" picker turns read-only.

## Commands, shortcuts and icons (web)

Everything is exported from `apps/web/src/components/command`.

**Commands** appear in the palette (`>` mode, and in normal search when they match). Register global
commands at module load, or page commands while a component is mounted:

```tsx
import { registerCommand, useRegisterCommands } from '../components/command';
import { BookOpen, Radio } from 'lucide-react';

registerCommand({ id: 'create:runbook', title: 'Create runbook', section: 'Create', icon: BookOpen, href: '/runbooks/new', role: 'responder' });

function LogsPage() {
  useRegisterCommands(
    () => [
      {
        id: 'logs.live',
        title: live ? 'Stop live tail' : 'Start live tail',
        section: 'Logs',
        icon: Radio,
        shortcut: 'shift+l',
        contextual: () => true, // offered first when the palette opens on this page
        run: () => setLive(!live),
      },
    ],
    [live],
  );
}
```

A command can navigate (`href`), run code (`run`), or return a nested list
(`run: () => ({ id, title, commands: [...] })`, for example to pick a time range). `when(scope)`
hides it unless true; `scope` has the current `pathname`, `search` and the user's `role`.

**Shortcuts** are listed in the `?` sheet automatically:

```tsx
useShortcut('shift+l', 'Toggle live tail', () => setLive((v) => !v), { section: 'Logs' });
// or, outside React: registerShortcut({ id: 'logs.live', keys: 'shift+l', description: '…', run })
```

Keys can be a single key (`j`), a chord (`mod+s`, where mod is ⌘ on macOS and Ctrl elsewhere) or a
two-key sequence (`g r`). Shortcuts don't fire while typing unless `global: true` (modifier chords
only).

**Icons.** Search results use the provider's Lucide icon name. Common names are built in; register
others with `registerSearchIcon('book-open', BookOpen)`.

**Opening the palette from code:** `openPalette()` or `openPalette('#')` to start with a prefix.

## Favorites and saved views on your pages

Add these to a page header:

```tsx
import { SavedViewsMenu, StarButton } from '../components/command';

<PageHeader title="Monitors" actions={<><SavedViewsMenu page="monitors" /><StarButton /></>} />
```

- `<StarButton />` stars the current page (title, section and URL including filters). Pass `entry` to
  star something else: `<StarButton entry={{ type: 'monitor', entityId: m.id, title: m.name, url: `/monitors/${m.id}` }} />`.
- `<SavedViewsMenu page="monitors" />` lists the views saved for that page, saves the current URL as a
  new view and links to the views manager. `page` defaults to the first path segment. A view restores
  the page by navigating to its URL, so a page supports views as long as its filters live in the query
  string.

Recent pages need nothing: every navigation is recorded, titled from the sidebar entry and the page's
document title.

## How it works

- **Index.** `src/search/inverted.ts` is an in-process trigram index. Every 5 seconds each provider
  loads what changed since the last refresh; every couple of minutes (or when its `changeToken`
  changes) it reloads in full, which also drops deleted rows. Each replica keeps its own copy. The
  index holds at most 10 000 documents per type and 50 000 in total (`OPSVORN_SEARCH_INDEX_MAX_DOCS`);
  past that the type is marked partial and searches also query the database. Admins can see the
  index state under `GET /search/providers` and force a rebuild with the "Rebuild search index"
  command or `POST /search/reindex`.
- **Matching.** Text is lower-cased and accents are folded. Every word of the query must match:
  short words (up to 3 characters) need all their trigrams, longer ones half, so small typos still
  match ("paymnts gateway").
- **Permissions.** Providers can require a role, documents can be limited to users or teams, and
  restricted documents (private incidents) are checked against the provider's `visible` function.
  Matchers check permissions themselves.
- **Analytics.** Each search is noted in memory; keystrokes of one search within 10 seconds merge into
  one row, and a background loop writes them to `search_queries` every 15 seconds. Rows older than 30
  days are pruned. Search → Analytics shows volume, top searches, searches with no results and the
  share of searches where people opened a result, by type.
- **Storage.** `search_favorites`, `search_recents` (the last 200 per person), `search_saved_views`,
  `search_queries` and `search_user_prefs` (team picks and checklist state).

## API

All under `/api/v1`, signed in. Responses are JSON.

| Method and path | Description |
|---|---|
| `GET /search?q=&types=&limit=&offset=&explain=&origin=` | Search. Returns `jump` (exact matches), `top`, `groups` (per type, with `total`), `facets`, `suggestions`, `partial`, `source` and `took`. `origin` (`palette`, `page`, `api`, `opensearch`) is recorded for analytics. |
| `GET /search/providers` | Types, prefixes and (admins) index status. |
| `POST /search/reindex` | Admin: rebuild the index now. |
| `GET /search/analytics?days=7` | Admin: search analytics. |
| `GET, POST, DELETE /search/recent`, `DELETE /search/recent/:id` | Recent pages. `POST` takes `{ type, entityId?, title, subtitle?, url }` and an optional `q` (records which result a search opened). |
| `GET, POST, DELETE /search/favorites`, `PATCH, DELETE /search/favorites/:id`, `PUT /search/favorites/order` | Favorites (up to 100). |
| `GET /search/views?page=`, `POST /search/views`, `GET, PATCH, DELETE /search/views/:id` | Saved views: `{ name, description?, page, url, filters?, visibility: private \| teams \| org, teams? }`. Only admins share with teams they aren't in; viewers keep views private. |
| `GET, PUT /search/prefs`, `GET /search/teams` | Your teams and the known teams. |
| `GET /search/onboarding`, `POST, DELETE /search/onboarding/dismiss`, `POST /search/onboarding/skip` | The getting-started checklist. |
| `GET /search/my-alerts` | Open alerts you were notified about (used by "Acknowledge my alerts"). |
| `GET /search/people/:id` | A person: profile, teams, on call now and next, upcoming shifts, schedules and escalation policies. |
| `GET /opensearch.xml` | Lets browsers add Opsvorn as a search engine. |

## Getting-started checklist

Overview shows a checklist until every step is done or you hide it. Steps tick themselves off from
the data:

| Step | Done when |
|---|---|
| Connect a data source | An ingest key, scrape target, cloud account or agent-reported host exists, or telemetry has arrived (Opsvorn's own server host doesn't count) |
| Create your first monitor | Any monitor exists |
| Set up on-call | A schedule and an escalation policy exist |
| Publish a status page | Any status page exists |
| Invite your team | There is more than one user |
| Instrument an application | An app has sent spans (an APM service exists), or a RUM app or error issue exists. Client spans from HTTP and API checks (`opsvorn-synthetics`) don't count |
| Find anything with the command palette | You searched from the palette (personal) |

Each person can skip steps or hide the checklist; "Show the getting-started checklist" in the palette
brings it back. The first six steps are shared by the organization; the last one is per person.

## Trying it locally

`scripts/dev-ux.ts` starts Opsvorn with a small workspace to search: people and teams, services,
monitors, on-call schedules, incidents, a status page, favorites, recent pages, saved views and a
week of search analytics. Build the web app first, since the server serves it:

```sh
pnpm build
PORT=4053 pnpm --filter @opsvorn/server exec tsx scripts/dev-ux.ts
```

Sign in as `dev@example.com` / `opsvorn-dev-pass`. The data is in memory and `DATABASE_URL` is ignored,
so a real database is never seeded. To try it on Postgres, set `OPSVORN_UX_DATABASE_URL` to an empty
database, for example `postgres:///opsvorn_dev?host=/tmp`. The same data is in `pnpm demo` through
`scripts/demo-ux.ts`.
