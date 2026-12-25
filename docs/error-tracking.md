# Error tracking

Opsvorn turns exceptions from every part of a stack into one issue inbox:

- span errors from APM traces;
- browser and mobile RUM errors;
- error logs that carry an exception;
- crash reports from mobile apps;
- events from Sentry SDKs and the generic events API.

Events are grouped into issues by fingerprint. Each issue has a status, an owner, a priority, releases, users, tags, an activity history and alerts that can page the on-call engineer. The UI lives at `/errors`.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/errors/` | Ingest pipeline, grouping, issues, rules, releases, alerts, sources, integrations, runtime loops |
| `apps/server/src/api/errortracking.ts` | REST API under `/api/v1/errors` (`errorTrackingRoutes`), plus the Sentry intake at the root (`errorTrackingRootRoutes`) |
| `apps/web/src/pages/errors/` | Inbox, issue page, releases and settings under `/errors` |
| `apps/server/scripts/demo-errors.ts`, `dev-errors.ts` | Demo seed and a self-contained dev server |
| `apps/server/test/errors*.test.ts` | Tests |

```mermaid
flowchart LR
  apm[APM spans<br>recordSpanErrors] --> P
  rum[RUM errors<br>recordRumErrors] --> P
  logs[errors-logs loop<br>error logs with exceptions] --> P
  pull[errors-sources loop<br>registered pull sources] --> P
  sentry["Sentry SDKs<br>/api/:id/store, /envelope"] --> P
  api["/api/v1/errors/events"] --> P
  P[ingestErrorEvents<br>normalize, symbolicate, group] --> I[(et_issues<br>et_fingerprints<br>et_aliases)]
  P --> E[(et_events)]
  P --> S[(et_stats<br>et_issue_users)]
  P --> A[(et_activity)]
  A --> W[errors-webhooks loop]
  I --> R[errors-alerts loop] --> pg[Paging: createAlert]
  R --> ch[Notification channels]
```

## Model

| Table | What it holds |
| --- | --- |
| `et_issues` | One row per issue: `short_id` (shown as `ERR-<n>`), status, resolve mode, ignore conditions, assignee, priority, counts, first and last seen, first and last release, the latest sample event, links and the sources that reported it |
| `et_fingerprints` | Every fingerprint that maps to an issue; merging moves fingerprints, unmerging splits them out again |
| `et_aliases` | Issues merged into another issue, so old links and `ERR-<n>` references keep working |
| `et_events` | Stored events with stack frames, breadcrumbs, context, request, user and tags (pruned after `OPSVORN_ERRORS_EVENT_RETENTION_DAYS`) |
| `et_stats` | Hourly counts per issue, environment and release (they outlive pruned events) |
| `et_issue_users` | Distinct users per issue |
| `et_releases`, `et_sessions`, `et_session_users` | Releases with their commits, and session counts for release health |
| `et_fingerprint_rules`, `et_ownership_rules`, `et_alert_rules`, `et_alert_state` | Grouping, ownership and alert rules, and the open alert of each rule and issue |
| `et_activity` | The issue timeline: first seen, regressions, status changes, assignments, comments, alerts, links |
| `et_projects` | Sentry projects: the DSN's numeric id, public key, default service, environment and platform |
| `et_saved_filters`, `et_webhooks`, `et_source_maps`, `et_cursors` | Saved searches, outgoing webhooks, uploaded source maps, loop cursors |

An issue's **status** is `unresolved`, `resolved`, `ignored` or `archived`. Its **priority** is `high`, `medium` or `low`. Nobody needs to set priority by hand. The `errors-maintenance` loop scores unresolved issues seen in the last week:

- **high:** fatal errors, at least 100 events in 24 hours, at least 50 users, or a regression with at least 10 events in 24 hours;
- **low:** warnings and info with fewer than 50 events in 24 hours and fewer than 10 users;
- **medium:** everything else.

Priorities set by a person are never overwritten.

## Sources

| Source | How events arrive |
| --- | --- |
| `apm` | Every stored error span that APM groups into an issue (`telemetry/traces/store.ts` calls `recordSpanErrors`). It uses the APM fingerprint, so the APM issue and the unified issue match. Span ids and trace ids link the event to its trace. Sampled spans count with their sampling weight. |
| `rum` | Browser and mobile RUM error events (`telemetry/rum/ingest.ts` calls `recordRumErrors`), with the session, view, user, browser and country. Synthetic sessions are skipped. |
| `logs` | The `errors-logs` loop reads `error` and `critical` log lines that carry exception data: `error.kind`, `error.type`, `error.stack`, `error.message`, `exception.type`, `exception.message`, `exception.stacktrace`, or a stack trace in the message. Other error logs stay plain logs. |
| `mobile` | Pull sources registered by the mobile area (see [Extension points](#extension-points)). |
| `sdk` | Sentry SDKs and the generic events API. |

`GET /api/v1/errors/sources` lists the registered sources with their event and issue counts, and **Settings → Sources** shows them.

### Sentry SDKs

Any Sentry SDK can send events to Opsvorn. Create a project under **Settings → Projects & DSNs** (admin). Each project has:

- a numeric id, because SDKs require one in the DSN;
- a public key;
- a default service, environment and platform.

The DSN is `https://<public key>@<your Opsvorn host>/<project id>`. A path in `OPSVORN_BASE_URL` is kept.

```js
import * as Sentry from '@sentry/browser';

Sentry.init({
  dsn: 'https://3f1c…@opsvorn.example.com/1',
  release: 'web-frontend@1.43.0',
  environment: 'prod',
});
```

```python
import sentry_sdk

sentry_sdk.init(dsn="https://3f1c…@opsvorn.example.com/2", release="0.19.4", environment="prod")
```

```properties
# Spring Boot (io.sentry:sentry-spring-boot-starter-jakarta), application.properties
sentry.dsn=https://3f1c…@opsvorn.example.com/3
sentry.release=checkout@2.15.0
sentry.environment=prod
sentry.in-app-includes=com.acme
```

The settings page shows these snippets with the real DSN filled in, for browser JavaScript, Node.js, Python, Java and plain HTTP.

**Endpoints.** These are served at the root, as SDKs expect, and CORS is enabled so browsers can post directly:

- `POST /api/<project id>/store/` takes one event.
- `POST /api/<project id>/envelope/` takes an envelope:
  - `event` items become error events;
  - `session` and `sessions` items feed release health;
  - `transaction`, `attachment` and other items are accepted and ignored.

**Mapping a Sentry event:**

- The key comes from `X-Sentry-Auth` (`sentry_key=…`), `?sentry_key=`, or the envelope's `dsn` header. An ingest key (`vgi_…`) is also accepted as the key.
- The service is the `service` or `service.name` tag, else the project's service.
- The environment is `environment`, else the project's environment.
- A release such as `web-frontend@1.43.0` is stored as `1.43.0`.
- Exceptions, chained causes, stack frames, breadcrumbs, user, request, contexts and tags are kept. A client `fingerprint` is honoured, including `{{ default }}`.

**Rotating a key.** `POST /api/v1/errors/projects/<id>/rotate` (admin) issues a new public key. Other instances accept the old key for up to 30 s, the DSN cache time.

**Rate limit.** Each project takes `OPSVORN_ERRORS_RATE_LIMIT` events per second (default 200). Beyond that the intake answers `429` with `Retry-After` and `X-Sentry-Rate-Limits`, which SDKs honour. Bodies can be up to 20 MB.

### Events API

`POST /api/v1/errors/events` takes:

- one event, an array, or `{events: [...]}` (at most 1,000 per request);
- gzip, deflate, br or zstd bodies.

It authenticates with an ingest key, the same as the other intake endpoints (`Authorization: Bearer vgi_…`; see [Ingest](telemetry/ingest.md)). A user API key or a signed-in responder also works. It answers `202` with `{accepted, rejected, duplicates, errors, events: [{eventId, issueId, shortId, isNew, regressed, duplicate}]}`.

```sh
curl -X POST https://opsvorn.example.com/api/v1/errors/events \
  -H 'Authorization: Bearer vgi_…' -H 'Content-Type: application/json' \
  -d '{"service":"checkout","env":"prod","release":"2.15.0","level":"error",
       "type":"TypeError","message":"Cannot read properties of undefined (reading '\''price'\'')",
       "stack":"TypeError: Cannot read properties of undefined (reading '\''price'\'')\n    at formatPrice (src/lib/money.ts:42:7)",
       "user":{"id":"u_123","email":"jo@example.com"},"tags":{"region":"eu-west-1"}}'
```

| Field | Notes |
| --- | --- |
| `service` (required), `env`, `release` or `version`, `platform` | Where it happened |
| `type` or `errorType`, `message`, `level` (`fatal`, `error`, `warning`, `info`) | What happened. The type and message default to the first line of the stack, else `Error` |
| `stack` (V8, Java, Python, Ruby, Go, .NET or PHP text) or `frames` (`[{file, function, module, line, column, inApp}]`), `causes` | The stack trace. `frames` are innermost first: the frame that threw comes first, as in stack trace text |
| `handled`, `culprit`, `url`, `resource` | Extra detail; unhandled errors count as crashes in release health |
| `user` (`{id, email, username, ip}`), `sessionId`, `traceId`, `spanId` | Correlation. IP addresses are hashed before storage |
| `tags`, `context`, `breadcrumbs`, `request` | Searchable tags and event detail |
| `eventId`, `ts` | Deduplication key (repeats are ignored) and timestamp (ms or ISO). Events older than 30 days are rejected |
| `fingerprint` | Client grouping, e.g. `["{{ default }}", "tenant-a"]` |
| `weight` | Events this one stands for (sampled clients) |

Every event updates the issue's counts and hourly stats. Only the newest 200 events of each issue are stored in full.

## Grouping

Every event gets a fingerprint, and every fingerprint belongs to one issue. The fingerprint is chosen in this order:

1. **The first matching fingerprint rule.** Rules are kept in position order.
2. **The client's fingerprint**, if the event sends one.
3. **The default fingerprint.**

**Default fingerprint.** It is a hash of the service, the error type and the top five in-app frames. When no frame is in-app, the top three frames are used. Without a stack, it is a hash of the service, the type, the normalized message (numbers, ids, UUIDs, URLs, e-mails and quoted strings replaced) and the resource. This is the same function APM uses, so an error reported by both APM and an SDK lands in one issue.

**Fingerprint rules** (**Settings → Fingerprint rules**, admin) have:

- matchers: all must match. Each is a glob over one of these fields: `type`, `message`, `module`, `path`, `function`, `service`, `env`, `source`, `platform`, `level`, `resource`, `url`, `release`, `culprit` or `tag.<key>`;
- a fingerprint template, such as `{{ default }}`, `{{ type }}`, `{{ message }}`, `{{ service }}`, `{{ env }}`, `{{ function }}`, `{{ module }}`, `{{ path }}`, `{{ resource }}`, `{{ level }}` or `{{ tag.region }}`, mixed with literals;
- an optional title for the issues it creates.

For example, `type:*ConnectionTimeout*` with `es-timeouts {{ service }}` folds every Elasticsearch timeout of a service into one issue.

Rules apply to new events only; existing issues keep their fingerprints.

**Source maps.** Minified JavaScript frames are mapped back to the original file, line and function with uploaded source maps:

- Upload with `POST /api/v1/errors/sourcemaps {service, release, file, map}` (responder). `map` is the JSON text or object, up to 20 MB. `file` is the minified file's URL or path; a `~/` prefix matches any host.
- Grouping and ownership use the mapped frames.

## Triage

The inbox shows unresolved issues by default. The status tabs (Unresolved, Resolved, Ignored, Archived, All) narrow the search. A search that names statuses itself, such as `is:resolved OR is:ignored` or `-is:archived`, lists every status it matches until you pick a tab. Each tab's count is the number of issues that tab lists. **Sort** by last seen, first seen, events, users, priority or trend (events in the second half of the period minus the first half). Select issues to resolve, ignore, archive, assign, prioritise or merge them in bulk.

**Search** uses the shared Opsvorn search syntax, with issue terms added:

| Term | Matches |
| --- | --- |
| `is:unresolved`, `is:resolved`, `is:ignored`, `is:archived` | Status. Without a status term, the inbox shows unresolved issues |
| `is:regressed`, `is:new` (first seen in the last 24 h), `is:assigned`, `is:unassigned`, `is:linked`, `is:unlinked`, `is:handled`, `is:unhandled` | Issue state |
| `assigned:me`, `assigned:none`, `assigned:team:payments`, `assigned:alan@example.com`, `team:payments` | Ownership |
| `env:prod`, `source:rum`, `release:1.43.0`, `service:checkout`, `level:fatal`, `priority:high`, `type:TypeError`, `platform:python` | Fields |
| `age:-24h`, `lastSeen:-1h`, `first_release:2.15.0` | Time and releases |
| `count:>100`, `users:>=10`, `id:ERR-12`, `user.email:jo@example.com` | Numbers, references, affected users |
| `region:eu-west-1` (any other field) | An event tag |
| free text, `AND`, `OR`, `NOT`, `-field:value`, parentheses | Title, message and culprit text, and boolean logic |

Saved searches are private to the user who saves them. Searches without an owner are shared with everyone; the demo seeds six. Admins can delete any saved search.

**Resolve modes.** `PATCH /api/v1/errors/issues/<ref>` with `{resolve: {mode, version?}}`:

- `now`: any later event reopens the issue as a regression, except events from releases older than the newest release the issue had been seen in when it was resolved.
- `in_version` with a version: only events from that release or newer reopen it.
- `next_release`: the issue is pinned to the next release of the service that Opsvorn sees. Events from that release or newer reopen it; events from the current release, or without a release, don't.

A regression sets `regressed_at`, records the release, adds an activity entry, fires `regression` alert rules and the `issue.regressed` webhook.

**Ignore.** `{ignore: {count?, users?, minutes?, until?}}`, or `{ignore: null}` to ignore forever. The issue returns to unresolved when any condition is met:

- `count` more events;
- `users` more users;
- after `minutes`;
- at `until`, an ISO time.

Ignored and archived issues keep counting events but never alert.

**Merge and unmerge.**

- `POST /api/v1/errors/issues/merge {target?, ids}` moves the fingerprints, events, counts, users and stats of the other issues into the target. The other issues leave the inbox, and their short IDs and links redirect to the target.
- `POST /api/v1/errors/issues/<ref>/unmerge {fingerprints}` moves those fingerprints and their events back to the issue they came from, or into a new issue when that one is gone.
- The **Fingerprints** tab of an issue shows each fingerprint's events and offers unmerge.

**Issue page.** It has these tabs:

- **Details:** the latest event's stack trace (mapped frames, source links when the release has a repository URL), breadcrumbs, request, context and tags; ownership, suspect commits, alerts, tag distribution, releases and environments; and links to the trace, RUM session and logs.
- **Events**, **Users** and **Similar issues** (same service or error type, scored on stack frames, message words and type).
- **Fingerprints**.
- **Activity**, with comments.

From the issue you can:

- link a ticket;
- open a case, or declare an incident when no case product is connected;
- copy a write-up as a GitHub issue, a Jira issue (wiki markup) or plain Markdown, with a link back to the issue.

## Ownership

Ownership rules (**Settings → Ownership**, admin) map events to owners:

| Kind | Pattern matches |
| --- | --- |
| `path` | In-app stack frame paths, with CODEOWNERS semantics (`/src/payments/`, `*.go`, `docs/**`). Deploy roots such as `/app/` or `/srv/www/` are ignored, so a repository path matches wherever it was deployed |
| `module` | A frame's module or package (`com.acme.checkout.*`) |
| `service`, `url`, `type` | The event's service, URL or error type (globs) |
| `tag.<key>` | An event tag |

**Owners** can be written as:

- `team:<name>` or `@org/<team>`;
- `user:<id or email>`, a bare e-mail, or `@<handle>` (the e-mail local part or the user's name).

**Assignment rules:**

- A new issue is assigned to the first owner of the first matching rule.
- With no matching rule, it goes to the service's team from the service catalog.
- Issues already assigned are never reassigned.

**Import a CODEOWNERS file** with `POST /api/v1/errors/ownership-rules/codeowners {text}` or **Settings → Ownership → Import CODEOWNERS**:

- The import replaces earlier imported rules.
- Lines are stored bottom-up after the hand-written rules, so the last matching CODEOWNERS line wins, and hand-written rules keep precedence.
- Lines with unknown users are reported as skipped.

## Alert rules and paging

Alert rules (**Settings → Alert rules**, admin) turn issues into notifications and pages.

| Trigger | Fires when | Threshold |
| --- | --- | --- |
| `new_issue` | A matching issue is first seen | — |
| `regression` | A resolved matching issue comes back | — |
| `spike` | Events in the window reach N times the issue's usual rate over the last 7 days, with at least 5 events | Times the usual rate, above 1 (default 3) |
| `users` | At least N distinct users hit the issue within the window | Users (default 10) |
| `frequency` | At least N events within the window | Events (default 100) |

Each rule has:

- **Filters:** `services`, `envs`, `teams` (issues assigned to the team, or of a service the team owns in the service catalog), `sources`, `levels`, and a `query` in the inbox search syntax.
- **`windowMinutes`:** the window for `spike`, `users` and `frequency` rules (default 60).
- **`page`:** when true, the rule opens a paging alert through the same `createAlert` seam monitors use, with the rule's `severity`. The alert goes to the rule's `serviceId`, else to the on-call service of the issue's service in the service catalog. The dedup key is `errors:<issueId>`, so there is one open page per issue and paging service.
- **`channelIds`:** notification channels that get a message whenever the rule fires.
- **`frequencyMinutes`:** how often an issue that keeps matching notifies the channels again.

`POST /api/v1/errors/alert-rules/preview` shows which issues a rule would fire for right now. The `errors-alerts` loop evaluates rules every 30 s.

**Closing alerts.** An open alert resolves by itself when:

- its issue is resolved, ignored, archived or merged away;
- for windowed triggers, the condition clears (an alert stays open for at least one window);
- the rule is disabled or deleted.

**Query monitors.** Error tracking monitors (`kind: error-tracking`, see [Query monitors](telemetry/monitors.md)) read this inbox. Their links open `/errors` and the issue page.

## Releases and suspect commits

A release is a service and a version. Releases are created:

- when an event first carries the version;
- from deployment change events, by the `errors-releases` loop. It reads `version`, `repo_url` and `commits` from the event metadata;
- through `POST /api/v1/errors/releases {service, version, env?, deployedAt?, repoUrl?, commits: [{sha, message, author, files, url, ts}]}` (responder), for example from CI.

**Release health** (`/errors/releases`) shows, for each release:

- adoption: its share of the service's sessions in the last 24 h;
- crash-free sessions and users;
- events, new issues and regressed issues.

Crash-free data comes from three places:

- SDK session updates (envelope `session` and `sessions` items);
- RUM sessions, where a session with an unhandled error counts as crashed;
- registered providers such as mobile crash reporting.

`/errors/releases/compare?service=&a=&b=` puts two releases side by side: health deltas, issues only one release has, and new or regressed issues. Issue lists on the release and compare pages count each issue's events in that release (`releaseCount`) and rank by it; the all-time total shows underneath when it differs. Their users column counts users across all releases.

**Suspect commits** are commits of the release the issue regressed in, else the release it first appeared in, that touched a file in the issue's in-app stack frames. Up to three are shown. Commits that touched frames nearer the top of the stack rank first. With a `repoUrl`, frames link to the source at the release's commit.

A release's commits come from the deployments that [delivery tracking](telemetry/delivery.md#commits-of-a-release) recorded for it first. Those list what landed since the previous deployment, with the files each commit changed when GitHub or GitLab push webhooks are connected. When no successful deployment of the release is known, the stored release is used. The repository URL comes from the stored release, then the service catalog, then the deployments.

## Webhooks

**Settings → Webhooks** (admin) sends issue activity to any HTTPS endpoint.

**Events:**

- `issue.created`, `issue.regressed`, `issue.resolved`, `issue.ignored`;
- `issue.assigned`, `issue.alert`, `issue.commented`.

The `errors-webhooks` loop delivers activity about 2 s after it happens, in order. A delivery is a JSON `POST` with these headers:

| Header | Value |
| --- | --- |
| `x-opsvorn-event` | The event name (`ping` for a test delivery) |
| `x-opsvorn-delivery` | The activity id, unique per delivery |
| `x-opsvorn-signature` | `sha256=<hex HMAC-SHA256 of the raw body with the webhook secret>`, when a secret is set |

The body is `{id, event, ts, issue: {id, shortId, title, culprit, service, level, status, priority, count, userCount, firstSeenAt, lastSeenAt, envs, assignee, assigneeName, url}, activity: {kind, text, actor, data}}`.

Verify the signature against the raw body:

```js
const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-opsvorn-signature'] ?? ''));
```

`POST /api/v1/errors/webhooks/<id>/test` sends a `ping`. Each webhook records its last status and error. Failed deliveries are not retried.

## Extension points

Other areas plug into error tracking through small typed seams. Each one is a module-level setter that the server calls once at startup.

| Seam | Module | Use |
| --- | --- | --- |
| `registerErrorSource({kind, name, description, list?})` | `telemetry/errors/sources.ts` | Adds a source. A pull source gives `list(ctx, {from, to, limit})`, which returns `ErrorEventInput[]`. The `errors-sources` loop polls it every minute with a per-source cursor, and events are deduplicated by event id. Push sources call `ingestErrorEvents(ctx, events, {source})` themselves. |
| `registerCrashFreeProvider(name, provider)` | `telemetry/errors/releases.ts` | Adds session and crash counts for a service and release in a time range, for example from mobile crash reporting. |
| `setErrorCaseSink(sink)` | `telemetry/errors/integrations.ts` | Opens a case in a case-management product from an issue. Without a sink, **Open case** declares an incident. |
| `setCommitSource(source)` | `telemetry/errors/commits.ts` | Reads a release's commits from a Git provider instead of the stored release. The server binds delivery tracking's deployments, with the stored release as the fallback. |

## API and permissions

Everything is under `/api/v1/errors`:

- **viewer:** all reads except webhooks, saved searches, and alert rule previews.
- **responder:**
  - issue changes, bulk changes, merge and unmerge;
  - comments, links and cases;
  - source maps and releases.
- **admin:**
  - deleting issues;
  - fingerprint, ownership and alert rules;
  - projects and key rotation;
  - webhooks.

Changes are written to the audit log.

| Route | Purpose |
| --- | --- |
| `GET /issues?q=&status=&sort=&from=&to=&limit=&offset=` | The inbox. Without `status`, lists unresolved issues, or `all` when `q` names statuses; the result's `status` is the tab listed and `counts` has the per-status totals |
| `GET /overview`, `GET /facets`, `GET /assignees` | Inbox header numbers, filter values, assignee picker |
| `GET\|PATCH\|DELETE /issues/<ref>` | Issue detail (`ref` is `ERR-12`, `12` or the id) and changes |
| `GET /issues/<ref>/events`, `/events/<id\|latest\|oldest>`, `/users`, `/similar`, `/writeup` | Issue tabs and write-up |
| `POST /issues/bulk`, `/issues/merge`, `/issues/<ref>/unmerge` | Bulk changes, merge, unmerge |
| `POST\|PATCH\|DELETE /issues/<ref>/comments…`, `POST\|DELETE /issues/<ref>/links…`, `POST /issues/<ref>/case` | Collaboration |
| `/saved-filters`, `/fingerprint-rules`, `/ownership-rules` (+ `/codeowners`), `/alert-rules` (+ `/preview`), `/projects` (+ `/rotate`), `/webhooks` (+ `/test`), `/sourcemaps` | Settings |
| `GET /releases`, `/releases/services`, `/releases/detail`, `/releases/compare`; `POST /releases` | Releases |
| `GET /sources`; `POST /events` | Sources and the events API |

## Retention and background jobs

| Loop | Interval | What it does |
| --- | --- | --- |
| `errors-logs` | 10 s | Turns error logs with exceptions into events |
| `errors-sources` | 1 min | Polls registered pull sources |
| `errors-alerts` | 30 s | Evaluates alert rules, pages, notifies and closes alerts |
| `errors-webhooks` | 10 s | Delivers issue activity to webhooks |
| `errors-releases` | 1 min | Creates releases from deployment change events |
| `errors-maintenance` | 10 min | Ends ignore periods, sets automatic priority, prunes old data |

All loops run on the leader only.

| Variable | Default | Effect |
| --- | --- | --- |
| `OPSVORN_ERRORS_EVENT_RETENTION_DAYS` | 30 | Days stored events are kept. Issue counts and stats are kept longer. |
| `OPSVORN_ERRORS_RETENTION_DAYS` | 90 | Days hourly stats and sessions are kept. Issues unseen for this long are deleted. |
| `OPSVORN_ERRORS_RATE_LIMIT` | 200 | Sentry intake events per second per project |

## Trying it

`pnpm --filter @opsvorn/server exec tsx scripts/dev-errors.ts` (with `PORT`) starts an in-memory Opsvorn with the error tracking demo, then prints the URL and a local webhook sink. Sign in as `demo@example.com` / `opsvorn-demo`. The demo seed (`scripts/demo-errors.ts`, part of `pnpm demo`) creates:

- a regressed checkout `TypeError` with suspect commits;
- a payments timeout spike that paged the payments on-call;
- a RUM `ReferenceError` affecting 312 users;
- an issue resolved in the next release, and an ignored noisy issue;
- releases with health, a CODEOWNERS import and alert rules;
- a live feed of new events and sessions every 20 seconds.

## Limits and known gaps

- Unmerge moves stored events and estimates counts from them, so counts of pruned events stay with the original issue.
- Sentry `transaction`, `attachment`, `profile` and `replay` items are ignored; traces come in through APM intake.
- `sourcesContent` in source maps is not used for source context; frames show the mapped location only.
- Webhook deliveries are not retried and are not yet routed through the outbound URL guard.
- The webhook cursor starts at the time the first webhook loop runs, so activity from before (such as the demo seed's backdated history) is not delivered.
