# Product quality sweep

The baseline numbers below describe the original pre-rename sweep, not a release certification. For the private Opsvorn launch use the [focused checks](../README.md#development) against disposable data. Signed-out `/` and `/welcome` render the product page; private routes still require sign-in.

Each team tested its own area of Vigil. This sweep tests the merged product as a whole: every API route for every role, every page in the browser, and the paths that cross areas. It leaves crawlers behind that catch regressions.

## What runs

| What | How to run it | What it checks |
| --- | --- | --- |
| API crawl | `cd apps/server && VIGIL_TEST_WORKERS=2 pnpm exec vitest run test/qa-api.test.ts` | Collects every registered route through Fastify's `onRoute` hook (1,764 routes) on a demo-like seed, then calls them as an admin, a viewer and an anonymous caller. |
| Golden paths | `cd apps/server && VIGIL_TEST_WORKERS=2 pnpm exec vitest run test/qa-flows.test.ts` | Flows that cross areas, at the API level. |
| UI crawl | `cd apps/server && pnpm exec tsx scripts/qa-crawl.ts --serve --out <dir>` | Starts the demo on port 4072 (`--port` to change it), waits for its telemetry and database backfills, then opens every page and the first detail page of each list in Chromium as an admin, a viewer and a signed-out visitor. It writes `crawl-<tag>.md`, `crawl-<tag>.json` and a screenshot of each page. `--base <url>` crawls a server that is already running, `--width <px>` sets the window width (1440 by default), and `--roles` and `--depth` narrow the crawl. |
| Keyboard check | `cd apps/server && pnpm exec tsx scripts/qa-crawl.ts --serve --a11y --out <dir>` | Checks accessible names, field labels, visible focus, the first Tab stops and dialog focus on the 13 most used pages. |

The API crawl checks:
- **Admin:** every GET is called, with path parameters filled from list endpoints or seeded ids. No response may be a 5xx, and every 2xx JSON response must parse.
- **Anonymous:** every route must answer 401, except the routes in `PUBLIC`. Each of those is listed with its reason (intake with its own keys, status pages and badges, health, webhooks that carry their own secrets, downloads, CORS preflights).
- **Viewer:** every write (POST, PUT, PATCH, DELETE) is refused. The exceptions are their own things (`PROFILE`, each with its reason) and POSTs that only read (`QUERY_POSTS`). A separate test tries a viewer on another user's contact methods, notification rules, team, assistant document and API keys.
- **API areas:** every `/api/v1` prefix maps to an `API_AREAS` entry, so custom roles and scoped keys can be given it.

`QA_SEED=core` skips the pillar seeds for a faster run (about 15 s instead of about 55 s). `QA_REPORT=<file>` writes every call and its status as JSON. `QA_HANDOFFS=1` also runs the tests for the handed-off bugs below; they fail until those bugs are fixed.

## Baseline (`de2fe35`)

- **Server suite:** 205 files passed and 3 skipped; 3,821 tests passed and 11 skipped (520 s).
- **Flaky:** `test/incidents.test.ts` "mirrors linked alert activity" depended on the clock. Fixed below.

## API crawl results

These are the results with the full seed: 1,764 routes, with no 5xx responses for any role.

| Caller | Calls | Results |
| --- | --- | --- |
| Admin (GET) | 731 | 551 × 200, 94 × 404 (detail routes without seeded data), 43 × 400 (required query parameters), 37 × 401 (routes that take ingest keys or runner tokens), plus a few 204, 302, 405 and 409 |
| Viewer (writes) | 1,006 | 744 × 403, 99 × 401 (intake and runner routes that take other credentials), the rest on their own data or read-only POSTs |
| Anonymous | 1,764 | 1,613 × 401; the rest are public routes, each listed in `PUBLIC` with its reason |

## Golden paths

`test/qa-flows.test.ts` runs flows that cross areas through the public API and the real engine (checks, the dispatcher, escalation, incidents, status pages, workflows, cases, telemetry monitors and SLOs). Every target is a local HTTP server on port 0.

| Flow | What it proves |
| --- | --- |
| Monitor → alert → page → incident → status page | A healthy HTTP monitor goes down and opens one alert on its service, and a workflow subscribed to the monitor runs once. The policy pages Ana, and the dispatcher sends the page to her webhook with signed action links. She acknowledges from the link without signing in, which stops escalation to Ben. She declares an incident from the alert and posts it to the status page: the public page shows the incident and a major outage on the component, and doesn't show who is working on it. The target recovers, the alert resolves, and the incident goes to monitoring and then resolved. The public page then shows the component as operational and all three updates. The incident timeline has the alert's triggered, escalated, acknowledged and resolved events and each status update. A viewer can read the incident but can't post updates. |
| Synthetic test → case | A manual run of a failing two-step API test reports the failing step and doesn't open an alert. The scheduled run takes the test down and opens one alert, and the project's case rule opens exactly one labelled triage case for it, with the rule's comment. The alert resolves when the target recovers. |
| Telemetry → monitors and dashboards | Datadog Agent metrics, Datadog logs and OTLP traces are ingested. A log monitor and a metric monitor on that data page the service's on-call, and a dashboard over all three renders for a viewer with the same queries the web app runs. |
| SLO burn → page | An SLO that burns its error budget pages the service, even when its monitor doesn't page. The next tick keeps the one page open instead of paging again. |

## UI crawl

`scripts/qa-crawl.ts` starts from every sidebar entry and every route of `apps/web/src/App.tsx` that has no parameters. It follows the links in each page's `<main>` breadth first, to a depth of 3, and opens each route pattern once, so of each list only the first row's page is opened. It uses three tabs at a time. The viewer visits the pages the admin found; the signed-out visitor visits the public pages. A page counts as loaded when nothing is loading and no API call has been in flight for 600 ms, or after 15 seconds. A page still loading then gets a second visit at the end of the crawl, so a stall while the machine is busy doesn't also hide the pages it links to. Requests to other hosts are blocked and recorded.

What it records for each page:
- **Page errors, console errors, API 4xx and 5xx, failed requests.**
- **Error states:** a "Something went wrong" panel. When its text is about roles or permissions it's counted separately, as a permission notice shown as an error; viewers should get the "You don't have access" notice, which is counted as an access notice.
- **Page not found, still loading after 15 s (twice), horizontal overflow** (with the elements that stick out). Pages that loaded only on the second visit are listed too.
- **Squeezed text:** truncated text left under 24 px wide. A card that clips its content hides this from the overflow check.
- **Empty states:** listed so someone can check that each one is expected. Viewers see more, such as "Admins only".
- **Viewer write controls:** enabled buttons a viewer could press that would change something (Create, Save, Add, Remove, Import, Pause and the like), and links to new, edit, create or import pages. Controls inside a disabled fieldset count as disabled. The reviewed exceptions are listed below.

### Results

Both crawls ran at 1440 × 900 against the demo. The first ran at `5351ca2`, before the UI fixes; the final ran at `3d261a3`. The first crawl didn't yet tell permission notices apart from other error states, so its numbers are re-counted here with the final rules.

| Pages with | First crawl | Final crawl |
| --- | --- | --- |
| Pages visited (admin / viewer / signed out) | 377 / 377 / 6 | 375 / 375 / 6 |
| Page errors, console errors, API 5xx, failed requests, horizontal overflow, requests to other hosts | 0 | 0 |
| Still loading after 15 s | 0 | 0 |
| Page not found | 2: `/policies`, linked from the routing overview, for both roles | 0 |
| API 4xx | 2, viewer: a 403 from the SLO editor's preview, and a 404 for the admin's assistant conversation | 1: the assistant conversation |
| Error states | 1, viewer: the assistant conversation | 1: the same |
| Permission notices shown as errors | 3, viewer: the monitor editor (new and edit) and the new status page | 3: the same, handed off as H3 and H4 |
| Access notices ("You don't have access") | 0 | 8, viewer: the load test, SLO and workflow editors (new and edit), the new cloud security rule and the new product analytics monitor |
| Empty states (admin / viewer) | 21 / 36 | 21 / 36 |
| Viewer write controls | 108 pages, 26 of them real after review | 0 |

The crawls open the same pages, apart from ids and the first row of a few lists, which depend on the seed. The empty states were reviewed and are expected. Most are features without data in the demo, such as CI pipelines, Kafka clusters, deployments to prod and cloud accounts that aren't connected. The viewer's extra 15 are notices such as "Admins only", "Ingest keys are managed by admins" and "Only your own usage". The `/assistant/c/:id` error is expected: assistant conversations are private, and the viewer is opening the admin's.

In the final crawl, pages settled in a median of 1.3 s (p90 2.4 s, p99 7.2 s) with three tabs sharing the demo. The slowest were the flag monitoring tab (7.2 s, see Performance) and the pages that loaded next to it. The first three pages took 14 s and finished together, so the server was stalled rather than those pages (see Known gaps).

### Viewer write controls

`VIEWER_OK` in the crawl lists the controls a viewer may use, each matched to its page:

| Page | Controls | Why a viewer may use them |
| --- | --- | --- |
| Any | Pause live updates, Add to or Remove from favorites | Their own view and favorites. |
| `/metrics`, `/logs`, `/logs/analytics`, product analytics funnels and insights | Add, Add query, Add formula, Edit as code, Add facet, Add field, Add step, Add series | They change the query on screen, not saved data. |
| `/product-analytics`, `/rum/replay/:id` | Pause, Pause (space) | Live stream and replay player controls. |
| `/assistant/*` | New chat, New notebook, New investigation, Create key, "Create a monitor for …" | Their own conversations, notebooks, investigations and assistant keys. The last one is a suggested prompt; the assistant's tools check the role before changing anything. |
| `/profile` | Add, Add rule, Create API key | Their own contact methods, notification rules and keys. The API crawl's cross-user test shows they can't change anyone else's. |
| `/config-as-code` | Import | A tab that converts another tool's export into documents. Nothing changes until someone with the role applies them. |
| `/infrastructure`, `/data-sources/cloud/*`, `/integrations/*` | Add hosts, Set up, Connect a Slack or Teams channel | They open setup guides. |
| `/catalog/import`, `/catalog/new` | Upload files, New on-call service | They fill in a local form whose save is disabled for viewers. Since `8936451` viewers get no links to these pages. |
| `/usage/attribution` | Remove (dimension) | Chips of the group-by selector, which is a query control. |

The first crawl flagged 108 viewer pages. Most were controls that the list above now accepts, such as Pause live updates on every live page. With the final list, 26 of those pages still had flagged controls:
- the editors fixed above: load tests, SLOs, workflows, cloud security rules and product analytics monitors;
- "New request" on eight on-call pages, and "Add" on time off;
- the Remove chips of disabled multi-selects, such as "Remove Ops webhook", on seven settings pages and in the status page editor (`d96f9b6`);
- the security rule editor's two pages, which were already read-only through a disabled fieldset. The crawl now counts such controls as disabled.

A crawl after those fixes found 11 more pages: the catalog's Import tab on six pages, the Monitor shortcut on funnels and insights, two scorecard fixes that open the monitor editor, and the usage attribution chips. `8936451` and `bb13d68` fixed the first three; the chips are a query control and were added to the list. The final crawl found none.

### Performance

- **Range-keyed queries ran twice.** `useTimeRange` set `now` once when the page first rendered and again from an effect after mount. That changed `from` and `to` in every query key, so each range-keyed query on the 53 pages that use the hook ran twice when the page loaded. Picking a range also ran them twice more: `setPreset` moved the clock before the router applied the new range, and the effect moved it again. PGlite runs one query at a time, so the duplicates waited behind each other. On the flag monitoring tab, the second impact query finished after 6.5 s. Measured in Chromium against the demo, with each query counted:

  | Page or action | Before | After (`fde5863`) |
  | --- | --- | --- |
  | `/feature-flags/:key?tab=monitoring` load | impact ×2 (3.1 s, 6.5 s), exposures ×2 | ×1 each (impact 1.7–1.9 s) |
  | `/logs` load | search, histogram and facets ×2 each | ×1 each |
  | `/apm` load | services ×2 | ×1 |
  | Picking a new range, picking the same range again, back/forward, Refresh | 3, –, 2, 1 | 1 each |
  | Live 5-minute range over 12 s | – | 2 (the load and one tick) |

- **The flag impact query is still the slowest request.** `flagImpact` in `flags/usage.ts` runs four span queries grouped by `@feature_flag.<key>` over the chosen range: count, error rate, p95 per bucket and overall p95. On the demo's PGlite they take 1.4–2.2 s together, and because PGlite runs one query at a time, `/auth/me` waits for them too (5 ms becomes 1.3 s). Postgres runs them on separate pool connections. A real fix belongs in the telemetry query engine, which a running branch is changing: computing count, errors and p95 in one grouped pass. So this is recorded rather than fixed.
- **Slow pages in the crawl were the server, not the pages.** Pages that took 15 s in one crawl, such as `/network`, `/data-streams` and `/databases`, took about 1.3 s in the other crawl and for the other role. They had been waiting behind heavy queries from the pages loading next to them.

### Keyboard and screen readers

`--a11y` checks 13 of the most used pages and their dialogs.

| | First run | Final run |
| --- | ---: | ---: |
| Controls without an accessible name | 3 | 0 |
| Form fields without a label | 28 | 1 (the monitors tag filter, H2) |
| Focusable controls without a visible focus style | 9 | 0 |
| Command palette: named, focus trapped, Escape closes, focus returns | yes / no / no / no | yes / yes / yes / yes |
| Import monitors, Declare incident dialogs | yes / yes / yes / yes | yes / yes / yes / yes |

The first run already had the `Modal` and `Drawer` fix (`329e342`). Before it, they had no accessible name or focus trap and didn't return focus, though Escape worked. Part of the drop in "no visible focus" came from the check itself, which now accepts a focus ring drawn on a wrapper up to two levels up (as `TagInput` and the search fields do). Every page reaches `main` within five Tab stops, but there is no skip link.

### Screen widths

The admin's pages were crawled at three window widths with `--roles admin --depth 1`: every seed page and one page of each route pattern its links lead to. At 1024 × 768 the sidebar leaves about 720 px for the page, and pages with a facet panel have about 470 px for their table.

| Crawl | Commit | Width | Admin pages | Horizontal overflow | Squeezed text |
| --- | --- | --- | ---: | ---: | ---: |
| First | `3d261a3` | 1024 | 310 | 13 | not checked yet |
| After the overflow fixes | `ea32331a` | 1024 | 310 | 1 | not checked yet |
| With the squeezed check | `2b420d1a` | 1024 | 303 | 1 | 11 |
| After the table fixes | `f436085a` | 1024 | 309 | 1 | 2 |
| Final | `caba335d` | 1024 | 309 | 0 | 0 |
| Final | `caba335d` | 1440 | 309 | 0 | 0 |
| Final | `caba335d` | 1920 | 309 | 0 | 0 |

The crawl at `2b420d1a` opened fewer pages because five pages, among them `/synthetics`, were still loading after 15 s, so their links weren't followed (see Start-up stall in Known gaps). Since `42b6b28c` such pages get a second visit: in the final crawl at 1024, `/`, `/monitors` and `/synthetics` stalled the same way and loaded in 1.4 s on their second visit. The final crawls at 1440 and 1920 ran against one demo after its database backfill had finished, and every page loaded on its first visit. The crawl at `f436085a` was the first to open `/synthetics/ci` with the squeezed check, and a product analytics user with RUM sessions; both had problems. It also showed that database instance names were still squeezed, by the badges beside them rather than by the table. The final crawls opened anonymous users instead, so three users with sessions, two of them linked to RUM, were opened separately at 1024: none scrolls sideways or squeezes text.

**Horizontal overflow** (the page scrolls sideways):
- **Header actions that don't wrap:** the alert (+316 px), APM service (+23), data streams and pathways (+9) pages. `47c47395` lets `PageHeader` wrap its actions under the title, which keeps at least 20rem. `6cd5c3af` does the same for the incident header (+65).
- **Screen-reader-only "Actions" headers:** sensitive data (+287) and notebooks (+9). They are absolutely positioned, and the table's scroll box wasn't their containing block, so they stuck out of it. `ceda8291` makes the `Table` wrapper `relative`. The crawl measured these pages but named no element until `b9b0a645` taught it to look at absolutely positioned ones.
- **Rows and grids that don't shrink:** the status page card footer (+21, `85f43d72`), the synthetic suite details (+108, `2744b2a2`), the chaos experiment's environment picker (+60, `0cbc7990`), the routing inbound source cards (+5, `ea32331a`), and the product analytics user profile (+65, only for users with RUM sessions, `caba335d`).
- **Logs** (+95): the log list's columns didn't fit beside the facets, and the message column was 0 px wide. `125b7645` lets the Host and Service columns give up width before the message drops below 10rem.

**Squeezed text** (a name or message truncated to a few pixels inside a card that clips it, which the overflow check can't see; `fe8069d4`):
- **Tables:** cloud security findings, inventory, identity, IaC scans, rules and settings (`4bc9227f`), database queries and instances (`d7c44e0c`) and detection rules (`c20b22dc`). Their name columns were 0 px wide, and headers ran together ("RULESEVERITY"). Each table now has a minimum width that leaves its name column about 12rem, and scrolls sideways inside its card when the pane is narrower. At 1440 and 1920 they fit without scrolling.
- **Badges beside a name:** database instances (`52d59d8c`) and CI batches (`0d49851c`) wrap their badges under the name when the column is narrow. Synthetic suite tests show their tags only when the list is at least 36rem wide (`2b420d1a`).
- **Catalog scorecards:** "Needs the most work" shows the owner only when the list is at least 24rem wide (`f436085a`).

## Fixes

Each fix is its own commit, in a file that no running branch had changed when it was made.

| Commit | Area | Fix |
| --- | --- | --- |
| `dbcc19b` | incidents | `test/incidents.test.ts` is deterministic. The alert in "mirrors linked alert activity" is backdated a minute, so its log entries always fall inside the incident's timeline window. |
| `0774b36` | web | React, React Router and TanStack Query load as a preloaded `framework` chunk (303 kB) that rarely changes, next to a 208 kB entry. The entry used to be 505 kB, so every release made browsers download the framework again. |
| `8cd0559` | status pages | Public and internal status pages were cached for 15 seconds and the cache was cleared only on incident events, so a component showed operational for up to 15 seconds after its monitor went down. Cache entries now record their monitors, and a monitor state change clears just those pages. Found by the golden path. |
| `579416d` | routing | The Escalation step on the routing overview linked to `/policies`, which opened "Page not found". It now opens the escalation policies. Found by the UI crawl. |
| `329e342` | web | `Modal` and `Drawer` keep Tab inside the panel, return focus to the button that opened them, and are named by their title. |
| `e1ca203` | web | The command palette keeps Tab inside, and Escape closes it even after a click on plain text moved focus out of the input. |
| `f40271d` | web | `ErrorState` shows a 403, or an explicit `denied`, as "You don't have access" with a lock instead of "Something went wrong". `RequireRole` shows that notice in place of pages the role can't use. |
| `d96f9b6` | web | `Field` names its own control (not a nested field's), `SearchInput` is named after its placeholder, `TagInput` shows focus, and a disabled `MultiSelect` no longer lets keyboard users remove chips. The last one was the "Remove Ops webhook" chip on seven read-only settings pages, and the monitor chips in the status page editor. |
| `99fe605` | alerts, incidents, on-call | The alert severity and service filters, the incident commander filter, the swap status filter and the handoff notes box have accessible names. |
| `1ebeaf0`, `f580664`, `6fd79ca`, `af7af71`, `20dcde8` | load tests, SLOs, workflows, cloud security, product analytics | The new and edit routes need the responder role. Viewers used to get an editor whose save, and for SLOs the preview, failed with 403. |
| `cd2d88a` | on-call | Viewers no longer see "New request" for swaps on the eight on-call pages, and "Add time off" is disabled with a note. The server already refused both. |
| `fde5863` | web (all time-ranged pages) | `useTimeRange` fetched every range-keyed query twice when a page loaded, and three times after picking a range. See Performance. |
| `8936451` | catalog | Viewers no longer see the Import tab, whose Preview and Import were disabled for them anyway, the empty catalog's create and import actions, the service's New monitor button, or scorecard fixes that open the monitor editor. Scorecard links that explain how to send traces, logs or events stay. |
| `bb13d68` | product analytics | The Monitor shortcut on funnels and insights, which opens the monitor editor, is hidden from viewers. |
| `ab3f7346` | APM | An error issue raised on an inner span, such as email-sender's "SMTP send", linked to a resource page that was empty, because resource pages count only a service's entry spans. The link now shows only when the issue's spans include an entry span for that resource, as the span detail already did. |
| `47c47395`, `ceda8291`, `6cd5c3af`, `85f43d72`, `2744b2a2`, `0cbc7990`, `ea32331a`, `125b7645`, `caba335d` | web, incidents, status pages, synthetics, chaos, routing, logs, product analytics | Fourteen pages scrolled sideways at 1024 px. See Screen widths. |
| `4bc9227f`, `d7c44e0c`, `c20b22dc`, `52d59d8c`, `0d49851c`, `2b420d1a`, `f436085a` | cloud security, databases, security, synthetics, catalog | Names and messages were squeezed to a few pixels at 1024 px on twelve pages. See Screen widths. |

## Handed off

These bugs are in files that running branches still change, so they are recorded here rather than fixed.

| # | Area | Page or route | Steps | Expected | Actual |
| --- | --- | --- | --- | --- | --- |
| H1 | Platform (`shared/platform.ts`, `READ_POSTS` / `API_AREAS`) | `POST /api/v1/dashboards/widget-data`, `/notebooks/render`, `/logs/histogram`, `/logs/patterns`, `/llm/overview`, `/insights/analyze`, `/cost/values`, `/profiles/flamegraph`, `/profiles/diff`, `/paging/simulate`, `/security/rules/backtest` | Create a custom role with `workspace.read`, `telemetry.read`, `logs.read`, `oncall.read` and `security.read`, or an API key scoped to them. Open a dashboard, or call one of these routes. Test: `QA_HANDOFFS=1` in `test/qa-api.test.ts`. | They read data (the query is in the body) or are dry runs, so the read permission is enough. A built-in viewer is allowed. | 403 "Requires the Edit dashboards / Configure telemetry / Manage on-call / Manage security rules permission". Dashboards don't render for read-only custom roles. **Fix:** add read-only `area()` entries for these exact paths, as is already done for `/analytics/insights`. Matching on the last segment through `READ_POSTS` would also catch unrelated routes such as `/x/:id/test`. |
| H2 | Monitors (`apps/web/src/pages/monitors/MonitorList.tsx`) | `/monitors` | Tab to the tag filter with a screen reader. | It's announced by name. | The tag `Select` (line 411) has no `aria-label`. It's the keyboard check's only unlabeled field. **Fix:** `aria-label="Tag"`, as the type filter has `aria-label="Monitor type"`. |
| H3 | Status pages (`apps/web/src/pages/statuspages/StatusPageEditor.tsx`) | `/status-pages/new` | Sign in as a viewer or responder and open the page. | "You don't have access", as on other pages the role can't use. | "Something went wrong" with "Only admins can create status pages." **Fix:** pass `denied` to the `ErrorState` on line 303. |
| H4 | Monitors (`apps/web/src/pages/monitors/MonitorForm.tsx`) | `/monitors/new`, `/monitors/:id/edit` | Sign in as a viewer and open either page. | "You don't have access". | "Something went wrong" with "You need the responder role or higher to create or edit monitors." **Fix:** pass `denied` to the `ErrorState` on line 954. |

## Known gaps

- **Not crawled:** tabs that are buttons rather than links. Their content is checked only where a link carries the tab in the URL (`?tab=`).
- **No writes in the UI crawl:** it doesn't submit forms or press write controls. The API crawl and the golden paths cover writes.
- **Viewer pass:** the viewer opens the admin's pages, so the admin's private assistant conversation answers "Conversation not found" for the viewer. This is expected, and it's the one error state left.
- **Widths:** the admin's pages were crawled at 1024, 1440 and 1920 px; the viewer's and the signed-out pages only at 1440. Nothing narrower than 1024 px was crawled.
- **Narrow tables:** at 1024 px the tables on nine pages (six cloud security pages, database queries and instances, detection rules) scroll sideways inside their cards instead of squeezing their names. Hiding less useful columns at narrow widths would avoid the scroll, but which columns matter is each area's call.
- **Start-up stall:** until the demo's database history backfill (`scripts/demo-dbm.ts`) finishes, two to five minutes after the demo starts, requests can wait 20 s or more. Polled once a second, one `/auth/me` call took 23 s and returned just as the backfill logged its last line. The crawl used to start after the telemetry backfill, which ends shortly before, so its first pages took up to 14 s, or were still loading after 15 s. Since `7eeb8f52` the crawl also waits for the database backfill, and since `42b6b28c` a page still loading after 15 s gets a second visit. Which part of the backfill holds the server wasn't traced, and anyone opening the demo in its first minutes meets the same wait.
- **Skip link:** there isn't one, though `main` is reached within five Tab stops.
- **Flag impact:** it still takes 1.4–2.2 s on PGlite (see Performance).
