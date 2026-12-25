# RPA: bots for business tasks

Opsvorn RPA runs **bots**: browser and API automations that do business tasks on a schedule or on demand. Examples are downloading the daily payouts file from a payments portal, reconciling two order reports, or restocking low inventory after someone approves it.

Bots are built visually, versioned, and tested against a live browser. They are observable like any other service in Opsvorn:
- every run is a trace with a span per step;
- run logs land in Logs;
- run metrics land in Metrics;
- failures page the owning service's on-call.

The web app lives at **RPA** (`/rpa`). The API lives under `/api/v1/rpa`.

- [Concepts](#concepts)
- [Building a bot](#building-a-bot)
- [Step reference](#step-reference)
- [Targets and self-healing selectors](#targets-and-self-healing-selectors)
- [Expressions](#expressions)
- [Vault and environment variables](#vault-and-environment-variables)
- [Triggers](#triggers)
- [Approvals](#approvals)
- [Datasets](#datasets)
- [Work queues](#work-queues)
- [Locations](#locations)
- [Observability and paging](#observability-and-paging)
- [Limits](#limits)
- [Security model](#security-model)
- [API](#api)
- [Demo](#demo)

## Concepts

| Concept | What it is |
|---|---|
| **Bot** | A named automation with a draft definition, published versions, settings and triggers. A bot is a **browser bot** when any step needs a browser, otherwise an **API bot**. API bots start instantly and never launch Chromium. |
| **Definition** | Inputs, outputs and a tree of steps. The draft is what the designer edits; **publishing** freezes it as version *N* with a note. Scheduled, webhook, alert, dataset and queue runs always use the published version. **Rollback** republishes an older version. |
| **Run** | One execution: status (`queued`, `running`, `waiting`, `succeeded`, `failed`, `cancelled`, `timed_out`), inputs, outputs, files, a step timeline with screenshots, logs and a trace. Failed runs can retry automatically (attempts are linked) and can be re-run with the same or other inputs. |
| **Debug run** | A run of the draft from the designer (**Test run**). It can stop after a chosen step, so you can build a bot step by step. Debug runs never page and are hidden from history by default. |
| **Trigger** | What starts runs besides a person: schedules, webhooks, alerts, dataset batches and work queues. |
| **Approval** | A step that pauses a run until someone approves or rejects it in the approvals inbox. |
| **Dataset** | A typed table that bots read (loops, lookups) and write (append, update, upsert). It can be imported from and exported to CSV. |
| **Vault** | Credentials (logins, API keys, TOTP secrets, notes) sealed at rest. Bots use them by reference and the values are masked everywhere. |
| **Work queue** | Items of work (invoices, tickets…) that a bot processes one by one, with priorities, retries, deadlines and an audit trail. |
| **Location** | Where a run executes: the built-in location inside Opsvorn, or a private location's runner inside your network. |

## Building a bot

1. **RPA → Bots → New bot.** Start blank, from a [template](#templates), or by importing a bot exported from another Opsvorn (`opsvorn.rpa.bot` JSON).
2. **Designer.**
   - Add steps from the palette (browser, data, control, integration) and drag them to reorder or nest them in blocks.
   - Declare **inputs** and **outputs**. Inputs are text, number, boolean, date, secret (the name of a vault entry) or dataset, with defaults and required flags.
   - The designer validates every step and expression as you type. Problems are listed on the step and block publishing.
3. **Pick elements.** **Pick on page** opens the page in a real browser, either directly by URL or by first running the steps before the one you are editing. It shows a screenshot and a searchable list of the page's elements. Click one and Opsvorn builds a [target](#targets-and-self-healing-selectors) with several selectors.
4. **Test run.** Runs the draft with test inputs, optionally up to a chosen step. The debug panel shows each step's status, duration, screenshot, variables and logs as they happen.
5. **Publish** with a note. The **Versions** tab lists every version, shows a step-by-step diff between any two, and rolls back.
6. **Triggers and settings.** Add a schedule or other triggers. Set the owner team and service, concurrency, timeouts, retries, SLA, alerting and notifications, the location, screenshots and retention.

### Templates

**RPA → Templates** has working bots for common jobs, each with sample inputs and, where it makes sense, a schedule (added turned off):

| Template | What it does |
|---|---|
| Download a monthly invoice | Signs in to a vendor portal, downloads last month's invoice PDF and posts it to a channel. |
| Reconcile order counts | Compares the storefront's order count with the admin report and alerts a channel when they drift apart. |
| Check a competitor's price | Reads a price on a page, records it as a metric and notifies when it undercuts yours. |
| Renew a certificate in a vendor portal | Finds a certificate about to expire, asks for approval, renews it and downloads the new one. |
| Fill a form for every dataset row | Submits a web form once per dataset row and writes the confirmation number back. |
| Restart a stuck worker when an alert fires | Runs on an alert: signs in to an admin console, restarts the worker named in the alert and posts what it did. |
| Sync open orders between two APIs | API only: pages through one API and posts each new order to another. |

## Step reference

Every step has an id, an optional label, and an optional per-step timeout. It also has **On error**: `fail` (the default) fails the run, while `continue` records the failure and moves on. Text fields accept `{{ expressions }}`. "Save as" fields name the variable that receives the step's result.

**Browser** (the browser starts only when the first browser step runs):

| Step | What it does |
|---|---|
| `goto` Open URL | Navigates the current tab. Waits for `load`, `domcontentloaded`, `networkidle` or `commit`. |
| `click`, `dblclick` | Clicks an element (left, right or middle button). |
| `fill` Fill field | Replaces an input's value. Vault values are masked in logs. |
| `type` Type text | Types key by key with a delay, for fields that react to typing. |
| `select` | Selects an option of a `<select>` by value or label. |
| `check`, `uncheck`, `hover` | As named. |
| `press` | Presses a key or a combination (`Enter`, `Control+A`) on an element or the page. |
| `scroll` | Scrolls an element into view, or the page by an amount, to the top or the bottom. |
| `upload` | Sets a file input from the bot's assets or a file downloaded earlier in the run. |
| `download` | Clicks something that starts a download and keeps the file with the run. |
| `waitFor` | Waits for an element to appear or disappear, text, a URL, or network idle. |
| `switchTab` | Makes another tab current: the newest one, one by position, or one whose URL or title matches. |
| `switchFrame` | Runs the following steps inside an iframe, or back in the main page. |
| `dialog` | Decides what happens to `alert`, `confirm` and `prompt` dialogs from now on (by default they are dismissed). |
| `screenshot` | Captures the page or one element into the timeline. |
| `viewport` | Resizes the viewport. |
| `evaluate` Script in page | Runs JavaScript **inside the page**, never on the server. `vars` holds the bot variables; the return value is saved. |

**Data:**

| Step | What it does |
|---|---|
| `extract` | Reads the text, value or an attribute of an element, or of every match into a list. |
| `extractTable` | Reads an HTML table (or grid rows) into a list of objects keyed by the header cells. |
| `regex` | Extracts text with a regular expression (sandboxed, with a timeout). |
| `jsonPath` | Selects values from JSON with a JSONPath expression. |
| `set` | Computes a variable with an expression. |
| `output` | Sets one of the bot's outputs. |
| `log` | Writes a line to the run log (and to Opsvorn Logs, with the run's trace id). |
| `assert` | Fails the step when a condition is false. |

**Control:**

| Step | What it does |
|---|---|
| `if` | Runs `then` or `else` depending on a condition. |
| `loop` | Repeats `body` for every item of a list, every row of a dataset, or a range of numbers. |
| `paginate` | Runs `body` on every page of a list, clicking **Next** until it is gone or disabled. |
| `try` | Retries `body` with backoff. When it still fails, runs `catch` (with `error`) instead of failing the run. |
| `group` | Groups steps, for example a login sequence that an approval re-runs on resume. |
| `wait` | Pauses for a while. |
| `stop` | Ends the run with a status and a message. |

**Integration:**

| Step | What it does |
|---|---|
| `http` | Calls an API. The response `{ status, headers, body }` is saved; JSON bodies are parsed. |
| `notify` | Sends a message to notification channels (Slack, email, webhooks…; see **Channels**). |
| `metric` | Writes a metric point into Opsvorn, tagged with the bot. |
| `event` | Records an event on the Opsvorn events timeline. |
| `datasetRead` | Loads the rows of a dataset, optionally only rows whose columns match, into a list. |
| `datasetWrite` | Appends a row, updates rows by key, or upserts by the dataset's unique key. |
| `approval` | Pauses the run for a decision. See [Approvals](#approvals). |
| `subBot` | Runs the published version of another bot inline (in the same browser) and saves its outputs. Cycles are rejected and nesting is limited to 3 levels. |

## Targets and self-healing selectors

A **target** is an element described by an ordered list of selectors. The first one that matches wins:

| Selector | Matches |
|---|---|
| `testid` | `data-testid`. The most stable when the page has them. |
| `role` | ARIA role and accessible name (`button` "Sign in"). |
| `label` | A form field by its label. |
| `placeholder` | A field by its placeholder. |
| `text` | Visible text. |
| `css`, `xpath` | Structural fallbacks. |

Options are `exact` (whole-text match) and `nth` (which match to use; `-1` is the last). The picker proposes every selector it can find for an element, in the order above. When the first selector stops matching and a later one works, the step **heals**:
- the step succeeds, and the run timeline marks it **healed** with the selector that matched;
- the step span records `rpa.selector.healed`, and `rpa.step.healed` is incremented;
- the bot's **Health** tab lists the self-healed targets, so you can fix them before the fallbacks break too.

This keeps runs green through cosmetic page changes and still tells you to update the bot.

## Expressions

Expressions are a small, side-effect-free language used in conditions, `set`, outputs and step fields. Inside text fields they go between `{{ }}`:

```text
Hello {{ inputs.name }}, you have {{ count(orders) }} orders worth {{ formatNumber(sum(orders, 'total'), 2) }}
```

- **Values:** text in single or double quotes, numbers, `true`, `false`, `null`, lists `[1, 2]` and objects `{ a: 1 }`.
- **Operators:** `+ - * / %`, `== != < <= > >=`, `&& || !`, `??`, `cond ? a : b`, `a.b` and `a['b']`, `list[0]`.
- **Variables:** every variable saved by a step, plus:
  - `inputs`, `outputs`;
  - `env` (environment variables) and `vault`;
  - `run` (`id`, `number`, `attempt`, `trigger`, `startedAt`, `traceId`) and `bot` (`id`, `name`, `slug`, `version`);
  - `item` and `index` inside loops, `error` inside `catch`, and the saved approval decision.
- **Functions:**
  - text: `upper`, `lower`, `trim`, `capitalize`, `len`, `substr`, `slice`, `replace`, `replaceRegex`, `split`, `join`, `contains`, `startsWith`, `endsWith`, `padStart`, `padEnd`, `matches`, `regexGet`, `regexAll`, `string`, `urlEncode`, `urlDecode`, `base64`, `unbase64`;
  - numbers: `number` (understands `"$1,234.50"`), `int`, `round`, `floor`, `ceil`, `abs`, `min`, `max`, `sum`, `avg`, `toFixed`, `formatNumber`, `random`;
  - lists: `count`, `first`, `last`, `at`, `pluck`, `where`, `whereNot`, `sortBy`, `unique`, `reverse`, `range`, `flatten`, `compact`, `indexOf`, `difference`, `intersect`, `keys`, `values`, `merge`, `append`;
  - dates: `now`, `today`, `date`, `parseDate`, `formatDate`, `addDays`, `addHours`, `addMinutes`, `addMonths`, `diffDays`, `diffMinutes`, `startOfDay`, `startOfMonth`, `endOfMonth`, `weekday`, `toMillis` (formats use Luxon tokens such as `yyyy-LL-dd`; timezones are IANA names);
  - data: `json`, `toJson`, `jsonPath`, `get`;
  - other: `default`, `coalesce`, `if`, `isEmpty`, `type`, `bool`, `uuid`, `sha256`, `totp`.

  The designer's expression fields autocomplete these with signatures.

Evaluation is bounded:
- no access to prototypes, globals or the host;
- at most 1,000,000 operations per expression;
- text up to 1 MB and lists up to 100,000 items;
- regular expressions run in a sandboxed worker with a timeout, so a catastrophic pattern can't stall Opsvorn.

## Vault and environment variables

**RPA → Vault** holds entries of four types:

| Type | Fields |
|---|---|
| `login` | `username`, `password`, optional `totp` |
| `apiKey` | `key` |
| `totp` | `secret` (base32 or an `otpauth://` URI) |
| `note` | `value` |

- Use an entry as `{{ vault.payments_portal.password }}`. For an entry with a TOTP secret, `{{ vault.payments_portal.code }}` is the current code (RFC 6238). The algorithm, number of digits and period of an `otpauth://` URI are honoured.
- Access is **all bots** or **selected bots**. A bot can't read an entry it isn't allowed to use, and the designer flags such references before publishing.
- Values are sealed with the server secret, never returned by the API, and only opened to build the payload of a run of an allowed bot. Every value a run reads is **masked** (`••••`) in step details, logs, errors, outputs and variables before anything is stored.
- Writes need the **admin** role. Bot editors (responders) can use the entries their bots are allowed to read.

**Environment variables** (also under Vault) are plain, non-secret values shared by all bots, such as `{{ env.PORTAL_URL }}`. Use them to point the same bot at staging or production.

## Triggers

| Trigger | How it starts runs |
|---|---|
| **Manual / API** | **Run** in the UI (with an inputs form), or `POST /api/v1/rpa/bots/:id/runs`. API key runs are recorded with the trigger `api`. |
| **Schedule** | A cron expression in an IANA timezone, with optional business hours (days and a time window) and fixed inputs. The UI previews the next runs. Fire times missed while Opsvorn was down collapse into a single run. |
| **Webhook** | `POST /hooks/rpa/:botId/:token`, or `/hooks/rpa/:botId` with `Authorization: Bearer <token>` / `X-Opsvorn-Token`. Each input comes from the body key or query parameter of the same name, or from a JSONPath mapping. `?wait=<seconds>` (up to 120) waits for the result. Tokens can be rotated. |
| **Alert** | New Opsvorn alerts that match services, a minimum severity and optional text start the bot. A cooldown is applied per alert dedup key. Inputs are templates over `alert` (`summary`, `details`, `severity`, `service`, `url`, …). This is how bots do **auto-remediation**. |
| **Dataset batch** | **Run for every row** of a dataset (up to 1,000 rows), mapping columns to inputs. |
| **Work queue** | Attaching a bot to a [work queue](#work-queues) creates a queue trigger: each new item starts a run. |

Runs beyond a bot's **concurrency** wait their turn, ordered by priority (high, normal, low) and then age. **Disabling** a bot stops its triggers from starting runs, and nobody can run it until it is enabled again.

## Approvals

An `approval` step pauses the run in the `waiting` state and creates a request in **RPA → Approvals**. The request shows a title, details and the data to review (for example the list of items to restock). Channels on the step are notified with a link, and the bot's notification settings can also notify on approvals.

- **Approve** (with an optional comment) resumes the run in a new segment, on a fresh browser. Set **On resume, first re-run** to a step such as the login group so the bot gets its session back. Variables carry over (up to 1 MB). The decision `{ approved, comment, by, at }` is saved as a variable.
- **Reject** ends the run as `cancelled`.
- **Timeout** (default 24 hours) either rejects or fails the run. A failure pages.

Approvals and decisions are audited. Deciding needs the **responder** role.

## Datasets

**RPA → Datasets** holds typed tables: text, number, boolean, date and JSON columns, with an optional unique key.
- Create one empty or from a CSV. Types are inferred and can be changed.
- Edit cells inline, add and delete rows, and search.
- Import a CSV in **append**, **upsert** (by the unique key) or **replace** mode. Export to CSV at any time.
- Renaming columns migrates the rows. Deleting a dataset a bot uses requires confirmation.

Bots read datasets with `datasetRead` or `loop`, and write them with `datasetWrite`. Writes are validated against the column types.

## Work queues

**RPA → Work queues** are like orchestrator queues in classic RPA suites:
- Items have a reference, JSON data, a priority (`low`, `normal`, `high` or 0–10) and an optional deadline. The queue's SLA sets a default deadline.
- A bot attached to the queue claims new items within its concurrency, highest priority first, and starts a run per item.
  - Item data keys that match the bot's inputs become inputs.
  - An input named `item` receives the whole item as JSON.
  - An input named `reference` receives the item's reference.
- When the run succeeds the item is **done** and stores the run's outputs. When it fails the item returns to **new** until it has used the queue's attempts, then it is **failed** with the last error. Queue runs retry through these attempts, not the bot's retry setting. Cancelling an item's run fails the item.
- The dashboard shows counts per status, overdue items, throughput over 24 hours and each item's runs. Failed and done items can be processed again.

Add items from any app:

```bash
curl -X POST "$OPSVORN/api/v1/rpa/queues/$QUEUE/items" \
  -H "Authorization: Bearer $OPSVORN_API_KEY" -H 'Content-Type: application/json' \
  -d '{"items":[{"reference":"INV-1042","priority":"high","data":{"vendor":"Northwind","amount":129.5}}]}'
```

The UI also adds single items, CSV files and JSON lists.

## Locations

- **Built-in** (default): runs execute inside the Opsvorn server through the [long-running task](ARCHITECTURE.md#long-running-tasks-runnertasksts) seam. Browser bots launch Chromium in a separate process (`OPSVORN_BROWSER_PATH`, or `pnpm exec playwright install chromium`).
- **Private location**: set the bot's location to one of your [private locations](runners.md). Its runner (outbound HTTPS only) receives the run as an `rpa` task with the definition, inputs and the vault values the run may use. The runner executes it next to your internal systems and streams steps, logs and screenshots back. `OPSVORN_RUNNER_TASK_CONCURRENCY` limits how many tasks a runner runs at once.

A run executes in **segments**: one segment, plus one more after each approval. A segment fails the run when no runner picks it up within 10 minutes, when its runner goes silent for 90 seconds, or when Opsvorn restarts while it runs. The bot's retry setting then applies.

## Observability and paging

Every run emits telemetry into Opsvorn itself, so bots show up next to the services they touch:

- **Traces:** a root span `rpa.run` with a child span per step, under the service `rpa:<bot-slug>`. Attributes include `rpa.bot.*`, `rpa.run.*`, `rpa.step.type`, `rpa.step.status` and `rpa.selector.healed`. HTTP steps propagate `traceparent`, so calls into your instrumented services join the run's trace. **Trace** on a run opens it in APM.
- **Logs:** run log lines and a summary line per run, with `source: rpa`, tagged `bot`, `status` and `trigger`, and linked to the trace.
- **Metrics:**
  - `rpa.run.count` (tags `bot`, `status`, `trigger`);
  - `rpa.run.duration` and `rpa.run.queue_time` (ms);
  - `rpa.step.duration` (tags `bot`, `step_type`);
  - `rpa.run.steps` and `rpa.step.healed`.

  Build dashboards and monitors on them like any other metric.
- **Health tab:**
  - success rate, median and 95th percentile durations, SLA compliance and time saved (successful runs × the bot's manual minutes setting);
  - runs per day and a duration chart;
  - where it fails (steps that ended failed runs), self-healed targets and the slowest steps.
- **Paging:** link the bot to a service (**Settings → Alerting**). After *N* failed runs in a row (default 1) Opsvorn opens an alert on that service with the run link, error and step. The service's escalation policy pages its on-call. The next successful run resolves it. When the bot retries, it pages only after the last attempt fails. Debug runs never page.
- **SLA:**
  - *duration*: a run must finish within N minutes of being queued;
  - *deadline*: a successful run by HH:mm on given days in a timezone, for example "payouts downloaded by 09:00 on weekdays".

  A breach raises its own alert (a duration breach also marks the run). The next successful run resolves it, even a late one.
- **Notifications:** channels on failure, success and approval requests, independently of paging.

## Limits

| Limit | Value |
|---|---|
| Steps per bot / block depth | 500 / 8 |
| Sub-bot nesting | 3 levels |
| Loop iterations | 10,000 |
| Concurrency per bot | 1–10 |
| Downloads per run | 5 MB in total |
| Bot asset size (files for upload steps) | 1 MB |
| Screenshot size | 300 KB (JPEG, scaled down) |
| One variable / all variables | 2 MB / 8 MB |
| Outputs | 256 KB |
| Variables carried across an approval | 1 MB |
| Dataset rows / rows loaded in a run | 50,000 / 5,000 |
| Dataset columns | 100 |
| CSV upload | 12 MB |
| Work queue items per request / data per item | 1,000 / 64 KB |
| Webhook body | 1 MB |
| Run history | the bot's retention setting (default 30 days) |

## Security model

- **Roles:**
  - viewers see bots, runs and approvals;
  - responders build, run and publish bots, decide approvals and manage datasets and queues;
  - admins manage the vault and environment variables.
- **Secrets:**
  - Vault values are sealed at rest and never returned.
  - They are given only to runs of bots allowed to read them, and masked in everything a run records.
  - Screenshots are pixels and are **not** masked. Keep `screenshots: failures` (the default) or `off` for bots that show secrets on screen.
- **Code:**
  - `evaluate` runs inside the page's sandbox, never on the server.
  - Expressions can't reach the host.
  - Regular expressions run in a separate worker with a timeout.
- **Network:** browser steps can reach anything the location can reach. On the built-in location that is the Opsvorn server's network. Use a private location for internal systems, and restrict who can edit bots accordingly.
- **HTTP steps** never call cloud metadata or link-local addresses, however the address is spelled or resolved and on every redirect. With `OPSVORN_OUTBOUND_PRIVATE=deny` on the server or runner, they also refuse private networks, except targets listed in `OPSVORN_OUTBOUND_ALLOW`.
- **Webhooks:** tokens are random, shown once, hashed at rest and rotatable. A webhook can only start the published version of its bot.
- **Audit:** creating, editing, publishing, rolling back and deleting bots, triggers, datasets, vault entries and queues is audited, and so are approval decisions.

## API

All endpoints are under `/api/v1` and accept an API key (`Authorization: Bearer vgl_…`).

```bash
# Start a run and wait up to 60 s for the result (202 with the run if it is still going)
curl -X POST "$OPSVORN/api/v1/rpa/bots/$BOT/runs?wait=60" -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'Content-Type: application/json' -d '{"inputs":{"date":"2026-12-01"},"priority":"high"}'

# Run history (status is a comma list; includeDebug=true adds designer test runs)
curl "$OPSVORN/api/v1/rpa/runs?botId=$BOT&status=failed,timed_out&limit=50" -H "Authorization: Bearer $OPSVORN_API_KEY"

# One run with steps, logs, files, approvals and attempts; and what changed since the last success
curl "$OPSVORN/api/v1/rpa/runs/$RUN" -H "Authorization: Bearer $OPSVORN_API_KEY"
curl "$OPSVORN/api/v1/rpa/runs/$RUN/diff" -H "Authorization: Bearer $OPSVORN_API_KEY"

# Decide an approval
curl -X POST "$OPSVORN/api/v1/rpa/approvals/$APPROVAL/decision" -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'Content-Type: application/json' -d '{"approved":true,"comment":"Stock levels checked"}'

# Start a bot from another system with its webhook token (no API key needed)
curl -X POST "$OPSVORN/hooks/rpa/$BOT/$TOKEN?wait=30" -H 'Content-Type: application/json' -d '{"orderId":"A-1001"}'

# Export a bot (definition, settings and triggers) and import it elsewhere
curl "$OPSVORN/api/v1/rpa/bots/$BOT/export" -H "Authorization: Bearer $OPSVORN_API_KEY" > bot.json
curl -X POST "$OPSVORN/api/v1/rpa/bots/import" -H "Authorization: Bearer $OPSVORN_API_KEY" \
  -H 'Content-Type: application/json' -d @bot.json
```

| Area | Endpoints |
|---|---|
| Bots | `GET/POST /rpa/bots`, `GET/PATCH/DELETE /rpa/bots/:id`, `POST /rpa/bots/:id/clone`, `GET /rpa/bots/:id/export`, `POST /rpa/bots/import` |
| Versions | `POST /rpa/bots/:id/publish`, `GET /rpa/bots/:id/versions[/:version]`, `GET /rpa/bots/:id/diff?from=&to=`, `POST /rpa/bots/:id/rollback` |
| Runs | `POST /rpa/bots/:id/runs`, `POST /rpa/bots/:id/runs/batch`, `POST /rpa/bots/:id/debug`, `POST /rpa/bots/:id/picker`, `GET /rpa/runs`, `GET /rpa/runs/:id`, `GET /rpa/runs/:id/diff`, `GET /rpa/runs/:id/snapshot`, `POST /rpa/runs/:id/cancel`, `POST /rpa/runs/:id/rerun`, `GET /rpa/files/:id` |
| Health | `GET /rpa/overview`, `GET /rpa/bots/:id/health?days=` |
| Assets | `GET/POST /rpa/bots/:id/assets`, `DELETE /rpa/bots/:id/assets/:fileId` |
| Triggers | `GET/POST /rpa/bots/:id/triggers`, `PATCH/DELETE /rpa/triggers/:id`, `POST /rpa/triggers/:id/rotate`, `POST /rpa/schedules/preview` |
| Approvals | `GET /rpa/approvals?status=`, `GET /rpa/approvals/:id`, `POST /rpa/approvals/:id/decision` |
| Datasets | `GET/POST /rpa/datasets`, `POST /rpa/datasets/preview`, `GET/PATCH/DELETE /rpa/datasets/:id`, `GET/POST /rpa/datasets/:id/rows`, `PATCH /rpa/datasets/:id/rows/:rowId`, `POST /rpa/datasets/:id/rows/delete`, `POST /rpa/datasets/:id/import`, `GET /rpa/datasets/:id/export` |
| Vault | `GET/POST /rpa/vault`, `PATCH/DELETE /rpa/vault/:id`, `GET/PUT /rpa/env` |
| Work queues | `GET/POST /rpa/queues`, `GET/PATCH/DELETE /rpa/queues/:id`, `GET/POST /rpa/queues/:id/items`, `POST /rpa/queues/:id/items/:itemId/retry`, `DELETE /rpa/queues/:id/items/:itemId` |
| Templates | `GET /rpa/templates` |

## Demo

`pnpm demo` seeds RPA with about three weeks of history (`apps/server/scripts/demo-rpa.ts`). The bots drive the **Acme back office**, a small local web app the demo starts on a free port. It has a sign-in form with a one-time code, a paginated payouts table with a CSV export, an inventory page, an orders report and an invoice API. No bot touches a real third-party site.

| Bot | Kind | How it runs | What the history shows |
| --- | --- | --- | --- |
| Daily payouts export | browser | weekdays 06:00 UTC; must succeed by 07:00 (SLA); retries once after 5 min | Signs in, reads every page of payouts, checks the settled total, downloads the CSV and (since version 2) writes the payout ledger and the `acme.payouts.settled_total` metric. On one weekday the portal answered 503: the run and its retry failed, `Payments` paged Grace, she acknowledged, the SLA alert fired at 07:00, and her rerun once the portal was back resolved both alerts. For the last 5 days a fallback selector has found the renamed "Export CSV" link (self-healed, with a warning to fix the step). |
| Orders reconciliation | API | every 4 hours, and when `Checkout` pages | Compares the storefront API with the admin report, logs each check to a dataset and reports `acme.orders.reconciliation_diff`. One check about 20 hours ago found 4 orders missing from the admin report. |
| Restock low inventory | browser | weekdays 07:30 UTC | Finds items below their reorder point and asks a manager before it places purchase orders. Most requests were approved; Alan rejected one. Katherine started one by hand 47 minutes before the demo started: it waits in **Approvals** now. Approving it resumes the run in a fresh browser. |
| Vendor invoice entry | API | the "Vendor invoices" queue | Checks each vendor against the "Vendor master" dataset and enters the invoice through the API. The back office refuses invoices for Granite Fixtures (on hold), so that item failed all 3 attempts. Three new items wait when the demo starts, and a new one arrives every 4 minutes. |

The demo also creates:
- two vault entries: `acme_portal` (a login with a one-time code secret) and `acme_api` (an API key), each usable only by its bots;
- three datasets: Vendor master, Payout ledger and Order reconciliation log;
- the environment variable `PORTAL_URL`.

Runs that finished in the last 7 days also have their traces, logs and `rpa.*` metrics in Opsvorn, at the times they ran.

Browser bots need Chromium (`pnpm exec playwright install chromium`). Without it, their schedules and the payouts SLA stay off, and the history is seeded all the same.

To work on RPA alone, `pnpm --filter @opsvorn/server exec tsx scripts/dev-rpa.ts` starts Opsvorn in memory with only this demo data. Open http://localhost:4016/rpa and sign in as `dev@example.com` / `opsvorn-dev-pass`. Set `PORT` to use another port.
