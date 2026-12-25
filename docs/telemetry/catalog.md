# Software catalog and scorecards

The catalog lists every service, system, API, datastore, queue and team, with who owns it, who gets
paged, how healthy it is and how well it follows your standards. Entities come from definition files
(Backstage `catalog-info.yaml`, Datadog `service.datadog.yaml` / `entity.datadog.yaml`), from git
repositories that keep those files, from the UI and the API, and from telemetry: APM, logs and RUM
discover services nobody declared. **Scorecards** grade every entity against built-in and custom rules
evaluated over live facts (traces, logs, monitors, SLOs, paging, dashboards, deploys, alerts), and
the **Gaps** page lists what is unowned, unpaged, silent or drifting from its declared dependencies.

It is the equivalent of Datadog's Software Catalog and Scorecards (and a Backstage catalog), built
into the on-call product: an entity page can **page** its owner, and **Create service** wires a new
service end to end (definition, on-call service, escalation policy, latency and error monitors).

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/catalog/entities.ts` | The merged entity view (definitions, git, APM, RUM, logs, on-call) and entity writes |
| `apps/server/src/telemetry/catalog/definitions.ts` | Backstage, Datadog v2/v3 and Opsvorn definition parsing, Backstage and Datadog v3 export |
| `apps/server/src/telemetry/catalog/git.ts` | Git sources: GitHub fetch, sync, three-way merge and conflicts |
| `apps/server/src/telemetry/catalog/facts.ts` | Facts per entity and how monitors, SLOs and dashboards are linked to entities |
| `apps/server/src/telemetry/catalog/scorecards.ts` | Built-in rules, rule CRUD, evaluation, levels, history and the scorecards overview |
| `apps/server/src/telemetry/catalog/search.ts` | Search syntax, facets, sorting and CSV export |
| `apps/server/src/telemetry/catalog/health.ts` | Entity health, the dependency graph (declared + observed) and changes |
| `apps/server/src/telemetry/catalog/actions.ts` | Definition import, gaps and drift, create-service |
| `apps/server/src/telemetry/catalog/runtime.ts` | Background loops (scorecard evaluation, git sync) |
| `apps/server/src/api/catalog.ts` | `/api/v1/catalog/*` |
| `apps/server/src/shared/catalog.ts`, `shared/catalog-rules.ts` | API types and the rule language, shared with the web app |
| `apps/web/src/pages/catalog/` | `/catalog` pages |
| `apps/server/test/catalog-*.test.ts` | Tests (rules, definitions, git sync against a fake GitHub, the API) |

```mermaid
flowchart LR
  F[catalog-info.yaml<br>service.datadog.yaml<br>entity.datadog.yaml] -->|import / paste| E
  G[(GitHub / GHE)] -->|git sync, 3-way merge| E
  UI[UI / API edits] --> E
  SD[(service_definitions)] <--> E[(catalog entities)]
  APM[(APM services, service map)] -->|discovery| E
  LG[(logs)] -->|discovery| E
  RUM[(RUM apps)] -->|discovery| E
  OC[(on-call services)] -->|linked or matched| E
  E --> FA[facts]
  MO[(monitors, SLOs,<br>dashboards, alerts,<br>incidents, deploys)] --> FA
  FA --> SC[rules → levels]
  SC --> H[(daily history)]
  E --> GA[gaps and drift]
  E --> P[page owner → alert]
```

## Entities

An entity is identified by its **ref**, `kind:name` (`service:checkout`, `queue:kafka:orders`).
Names are case-sensitive, one line of up to 200 characters that does not start with a space or `/`,
and may contain `:` (in a ref, the part before the first `:` is the kind).

| Kind | What it is | Typical source |
| --- | --- | --- |
| `service` | Something that runs and serves requests or jobs: APIs, websites, workers | Definitions, APM, logs, RUM |
| `system` | A group of entities that make up a product (`partOf` / `system:` field) | Definitions |
| `api` | An interface a service provides (`providesApi`) and others consume (`consumesApi`) | Definitions |
| `datastore` | Databases, caches, search clusters | Definitions; APM peers of type `db` / `cache` appear in the graph |
| `queue` | Topics and queues | Definitions; APM peers of type `queue` appear in the graph |
| `team` | Owners. `owner` fields name a team | Definitions (Backstage `Group`) |

**Where the fields live.** For services, the ownership fields (display name, description, team,
tier, lifecycle, on-call service, runbook, repo, docs, chat, links, contacts, tags) are stored in
`service_definitions`, the table insights and the APM pages already use, so there is one source of
truth. Everything else (system, type, languages, relations, kind-specific `spec`, git provenance and
conflicts) is in `catalog_entities`, which holds all the fields of the other kinds.

**Sources.** Each entity lists where it was found: `definition` (it has a definition, from the UI,
the API, an import or git), `git` (a git source manages it), `apm` (APM has seen the service in
traces), `logs` (one of the 500 services with the most log lines in the last 24 hours, picked up at
each scorecard evaluation), `rum` (a RUM application names it as its service) and `oncall` (it is
linked to an on-call service). A service seen only in telemetry is in the catalog without owner or
tier and shows up in **Gaps** until someone claims it. Telemetry that Opsvorn writes about its own
work (synthetic checks, CI pipeline runs, robots and the audit log) adds no entities.

**On-call.** An entity is paged through its on-call service (`oncallServiceId`; definitions give
its name or id). A service without one is linked implicitly to the on-call service whose name
matches its own once lowercased with punctuation turned into `-` (`Order Worker` matches
`order-worker`), as long as exactly one service matches: the list shows `≈` next to it and the
`oncall.inferred` fact is true. On-call services that no entity maps to are listed in **Gaps**.

**Relations.** `dependsOn`, `providesApi`, `consumesApi` and `partOf`, each with a target ref.
Targets without a kind default to `service` (`api` for the API relations, `system` for `partOf`);
Backstage kinds are translated (`component:` is a service, `resource:` a datastore or queue,
`group:` a team). The `system` field is shorthand for `partOf: system:<name>`. The entity page also
derives ownership: an entity whose owner names a team entity lists it under **Owned by**, and the
team lists what it **Owns**.

## Definition files

`POST /catalog/definitions`, **Catalog › Import** and git sources all read the same formats. A file
may hold many YAML documents (`---`) or a JSON object, array or `{ "entities": [...] }`, up to 1 MB
and 500 documents. Only `http(s)` URLs are kept; anything else is dropped with a warning.

### Backstage (`catalog-info.yaml`)

| Backstage | Opsvorn |
| --- | --- |
| `Component` | `service` |
| `Resource` | `queue` when `spec.type` looks like one (queue, topic, kafka, sqs, sns, pubsub, stream, kinesis, rabbit, nats, eventhub, servicebus), else `datastore` |
| `API`, `System`, `Group` | `api`, `system`, `team` |
| `Domain`, `User`, `Location`, `Template` | Skipped (reported). `spec.domain` becomes a `domain:<name>` tag |

`metadata.name`, `title`, `description`, `tags` and `links` (a link of type `doc` sets the docs
URL; `repo` and `runbook` links are fallbacks), `spec.owner`, `lifecycle`, `type`, `system`,
`dependsOn`, `providesApis`, `consumesApis`; for APIs `spec.definition` (inline text, or a
`$text` URL); for groups `spec.members`, `spec.parent` and `spec.profile` (`displayName`, `email`).
Refs such as `group:default/payments` become `payments`. Annotations:

| Annotation | Sets |
| --- | --- |
| `opsvorn.com/oncall-service` | On-call service (name or id) |
| `opsvorn.com/tier` | `critical`, `high`, `medium`, `low`; also `0`–`9`, `tier1`, `p1`… (0 is critical, 1 high, 2 medium, 3 and up low) and `mission-critical`. The `tier` field of the other formats takes the same values |
| `opsvorn.com/runbook` | Runbook URL |
| `opsvorn.com/chat`, `slack.com/channel` | Chat channel |
| `opsvorn.com/language` | Languages (comma-separated) |
| `opsvorn.com/service-name` | Entity name when it differs from `metadata.name` (the APM service name) |
| `github.com/project-slug`, `backstage.io/source-location` | Repository URL |

```yaml
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: web-frontend
  title: Web frontend
  annotations:
    github.com/project-slug: acme/web-frontend
    opsvorn.com/oncall-service: Storefront
    opsvorn.com/tier: high
    opsvorn.com/runbook: https://runbooks.example.com/web-frontend
  links:
    - { url: "https://docs.acme.example/web-frontend", title: Developer guide, type: doc }
spec:
  type: website
  lifecycle: production
  owner: group:storefront
  system: shop
  consumesApis: ["api:storefront-api"]
  dependsOn: ["component:api-gateway", "resource:redis"]
```

### Datadog

- **v3** (`entity.datadog.yaml`, `apiVersion: v3`): kinds `service`, `frontend` (a service of type
  `browser` unless `spec.type` says otherwise), `datastore`, `queue`, `system`, `api` and, as an Opsvorn
  extension, `team` (`library` is skipped). It reads `metadata` (`name`, `displayName`,
  `description`, `owner`, `links`, `contacts`, `tags`; links of type `runbook`, `repo` and `doc` set
  those URLs, a Slack contact sets the chat channel), `spec` (`lifecycle`, `tier`, `type`,
  `languages`, `dependsOn`, `implementedBy` (read as `dependsOn`), `componentOf` (its `system:`
  entry sets the system, the others become `partOf`), `components` for systems and `interface` for
  APIs: `fileRef` or `url`, or an inline `definition`) and
  `extensions: { opsvorn/oncall-service: <name or id> }`.
- **v2, v2.1, v2.2** (`service.datadog.yaml`, `schema-version: v2…` or any document with
  `dd-service`): read by the same parser as **Insights › Service definitions** (`dd-service`,
  `display-name`, `description`, `team` or `dd-team`, `tier`, `lifecycle`, `contacts`, `links`,
  `repos`, `docs`, `tags`, `extensions.opsvorn/oncall-service`). The catalog also reads `application`
  (the system), `type`, `languages` and `dependencies` or `depends-on` (refs it depends on); other
  fields are ignored with a warning.

```yaml
apiVersion: v3
kind: service
metadata:
  name: order-worker
  displayName: Order worker
  owner: payments
  links:
    - { name: Runbook, type: runbook, url: "https://runbooks.example.com/order-worker" }
spec:
  lifecycle: production
  tier: high
  type: worker
  languages: [java]
  componentOf: ["system:commerce"]
  dependsOn: ["queue:kafka:orders", "datastore:postgresql:shop"]
extensions:
  opsvorn/oncall-service: Payments
```

### Opsvorn format

A flat object: `kind` (default `service`), `name`, `title`, `description`, `owner` (or `team`),
`tier`, `lifecycle`, `system`, `type`, `languages`, `runbook`, `repo`, `docs`, `chat`, `oncall`,
`links`, `contacts`, `tags`, `spec` and relation lists (`dependsOn`, `providesApis`, `consumesApis`,
`partOf`) or `relations: [{ type, target }]`.

### Import and export

An import compares every document with the catalog and reports, per entity, `create`, `update`,
`unchanged` or `skipped` with the changed fields and warnings. `dryRun: true` only reports (the UI
previews before importing). Entities managed by a git source are skipped: change them in git.

Every entity's **Definition** tab (and `GET .../definition?format=backstage|datadog`) renders it back
as Backstage or Datadog v3 YAML, ready to commit next to the code. Teams export as Backstage
`Group`s only, since Datadog manages teams outside entity definitions.

## Git sources

**Catalog › Git sources** (admin) syncs definition files from GitHub or GitHub Enterprise
repositories. A source has a repository (`owner/repo`), branch, optional directory, API URL
(`https://api.github.com` by default, `https://ghe.example.com/api/v3` for GHE), an optional token
(read access to contents; stored sealed, never returned) and an interval (1–1440 minutes, default 15).

- The leader checks every minute for enabled sources whose interval has passed (a paused source only
  syncs on demand). A sync reads the branch head and stops there if the commit is the one it last
  applied. Otherwise it lists the tree and downloads the files named `catalog-info`,
  `service.datadog` or `entity.datadog` (`.yaml`, `.yml` or `.json`, under the directory if one is
  set) whose content changed since they were applied: at most 500 files of up to 256 KB, 15 s per
  request. **Sync** does the same on demand; **Force full sync** (`{ "force": true }`) re-reads
  every file even when nothing changed.
- Each entity remembers its file. An entity defined in two files of the source keeps the first (by
  path), and one that another source manages is skipped, both with a warning. An on-call service
  that is not found is reported, and the entity keeps the one it had.
- **Remove definition** is refused for git entities; delete the file and the next sync detaches the
  entity: it stays in the catalog as an ordinary definition, without git provenance. Deleting a
  source detaches its entities too.
- The result (`status` ok, unchanged or error, `commit`, `files`, `created`, `updated`, `unchanged`,
  `removed` for detached entities, `conflicts`, `warnings` and `error`) is returned by a manual
  sync, and its counts are kept on the source as its last status.

### Merge and conflicts

Git is the source of truth for the fields its files set, but edits in Opsvorn are not lost: every
sync does a **three-way merge** per field between what git said last time (the base), what it says
now and the current value.

| Git changed the field | Edited in Opsvorn | Result |
| --- | --- | --- |
| No | No / yes | Kept as is |
| Yes (including removing it) | No | Git's value (a field removed from the file is cleared) |
| Yes | Yes, to the same value | Git's value |
| Yes | Yes, differently | **Conflict**: the local value is kept and the field is listed on the entity, on **Git sources** and in **Gaps** |

The first sync of an entity has no base: git's value is applied for every field the file sets, and
fields it leaves out keep their Opsvorn values. A conflict is settled per field with **Use git** or
**Keep local** (`POST .../conflicts/resolve`); until then it is checked again at every sync.

## Scorecards

Rules belong to a scorecard and a level: **1 Bronze**, **2 Silver**, **3 Gold**. Each rule applies
to some entity kinds. For every entity:

- **Score**: the share of its applicable rules that pass.
- **Level**: the highest level whose rules all pass, together with every lower level's rules. One
  failed Bronze rule means no level, whatever else passes.
- Entities without applicable rules (teams, by default) are **unscored**.

### Built-in rules

Three scorecards come with Opsvorn: **Production readiness**, **Observability best practices** and
**Ownership & documentation**.

| Level | Rule | Scorecard | Expression | Kinds |
| --- | --- | --- | --- | --- |
| Bronze | Has an owner | Ownership | `has(owner)` | service, system, api, datastore, queue |
| Bronze | Pages someone | Production | `has(oncall.service)` | service, datastore, queue |
| Bronze | Has a tier | Ownership | `has(tier)` | service, datastore, queue |
| Bronze | Has a runbook | Production | `has(runbook)` | service, datastore, queue |
| Silver | Latency and error monitors | Production | `monitors.latency > 0 and monitors.errors > 0` | service |
| Silver | Monitors page on-call | Production | `monitors.paging > 0` | service |
| Silver | Has an SLO | Production | `slos.count > 0` | service |
| Silver | Has docs | Ownership | `has(docs)` | service, system, api |
| Silver | Has a repository | Ownership | `has(repo)` | service |
| Silver | Sends traces | Observability | `apm.lastSeenHours <= 168` | service |
| Gold | Has a dashboard | Observability | `dashboards.count > 0` | service |
| Gold | Logs carry trace ids | Observability | `logs.withTrace > 0` | service |
| Gold | Deployments tracked | Observability | `deploys.last30d > 0` | service |
| Gold | No stale critical alerts | Production | `alerts.staleCritical == 0` | service |

Admins can edit built-in rules like any other (name, scorecard, level, kinds, even the expression)
and turn them off, but not delete them.

### Custom rules

Admins add rules on the **Scorecards** page (**New rule**), with a live preview of the entities
that would pass or fail, or through `POST /catalog/rules`. A rule without kinds applies to services.
Expressions (up to 500 characters) are evaluated against the entity's facts:

| Syntax | Meaning |
| --- | --- |
| `"text"` or `'text'`, `800`, `true`, `false`, `null`, `["a", "b"]` | Literals |
| `owner`, `apm.p95` | Fact paths (below); unknown paths are rejected when the rule is saved |
| `==` (or `=`), `!=`, `<`, `<=`, `>`, `>=` | Comparisons. `==` is case-sensitive (`lower(owner) == "payments"`); `== null` and `!= null` test for a missing value |
| `and`, `or`, `not` (also `&&`, `\|\|`, `!`), `( )` | Logic |
| `x in ["a", "b"]`, `list contains "x"` | Membership, ignoring case (`tags contains "env:prod"`); on a string, `contains` looks for a substring |
| `startsWith`, `endsWith`, `matches` | String tests that ignore case (on a list, any item); `matches` is a glob with `*` and `?` (`name matches "pay*"`) |
| `has(x)` / `exists(x)` | The value is set: not null, blank or an empty list (0 counts as set) |
| `len(x)` / `count(x)`, `lower(x)`, `upper(x)` | Length of a string, list or object; case conversion |

A missing value (a service without traces has no `apm`) makes ordering comparisons false, so write
`apm == null or apm.p95 < 800` or `tier != "critical" or apm.p95 < 800` to exempt entities. A rule
that cannot be evaluated does not pass; its error shows on the entity's **Scorecard** tab.

### Facts

| Path | Meaning |
| --- | --- |
| `kind`, `name`, `title`, `description`, `owner`, `tier`, `lifecycle`, `system`, `type` | Definition fields |
| `language`, `languages`, `tags`, `runbook`, `repo`, `docs`, `chat`, `sources` | Definition fields and where the entity was found |
| `oncall.service`, `oncall.policy`, `oncall.people`, `oncall.inferred` | On-call service, its escalation policy, people on call now, matched by name |
| `apm.requests`, `apm.rps`, `apm.errorRate`, `apm.p95`, `apm.p99`, `apm.lastSeenHours` | APM over 24 hours (`errorRate` in percent, latencies in ms); no `apm` without traces in 7 days |
| `logs.count`, `logs.withTrace`, `logs.errors` | Log lines in 24 hours |
| `rum.apps` | RUM applications reporting the service |
| `monitors.count`, `monitors.paging`, `monitors.latency`, `monitors.errors`, `monitors.failing` | Monitors about the entity |
| `slos.count`, `slos.breaching` | SLOs, and those with an exhausted error budget |
| `alerts.open`, `alerts.critical`, `alerts.staleCritical` | Open alerts (critical ones open over 7 days are stale) |
| `incidents.open`, `incidents.last30d` | Incidents affecting the entity's on-call service |
| `dashboards.count` | Dashboards about the entity |
| `deploys.last30d`, `deploys.lastAt` | Deployment events (epoch ms) |
| `dependencies.upstream`, `dependencies.downstream`, `dependencies.declared` | Observed callers and dependencies, declared relations |

How resources are tied to entities:

- **Monitors**: tagged `service:<name>` (or `<kind>:<name>`), querying `service:<name>`, or
  routed to the entity's on-call service when no other entity shares it. A monitor **pages** when it
  is enabled and routes to an on-call service or a paging channel; it is a **latency** monitor when
  it is an APM duration query or an HTTP/API/browser check with a slow threshold, an **errors**
  monitor for error tracking or APM/log queries on error rate or `status:error`.
- **SLOs**: through their monitors, their on-call service when unambiguous, or by name.
- **Dashboards**: tagged, titled, or querying the entity.
- **Open alerts**: through their monitor's entities, else every entity paged through the alert's
  on-call service.
- **Incidents** (30 days): every entity paged through an on-call service the incident affects.
- **Deployments**: deployment change events whose service is the entity's name.

### Evaluation and history

The leader-only `catalog.scorecards` loop gathers the facts and evaluates every rule every 5 minutes
(first run 30 s after boot); **Evaluate now** (responder) and `POST /catalog/scorecards/evaluate`
run it on demand. Entity, rule and conflict changes re-score right away from the stored facts. One
snapshot per entity per day is kept for 90 days for the trend charts and team rollups.

## Search

The catalog search box (and `q` on the API) takes free text, which matches name, title,
description, owner, system, type, tags and languages, and `key:value` filters. Prefix a filter with
`-` to negate it, quote values with spaces, and use `*` as a wildcard (`owner:pay*`).

| Key | Matches |
| --- | --- |
| `kind:` | `service`, `system`, `api`, `datastore`, `queue`, `team` |
| `owner:` / `team:` | Owning team (`owner:none` for unowned) |
| `tier:`, `system:` | Tier, system (`none` for unset) |
| `lang:`, `lifecycle:`, `type:` | Language, lifecycle, type |
| `tag:` | `tag:env` (any value) or `tag:env:prod` |
| `source:` | `definition`, `git`, `apm`, `logs`, `rum`, `oncall` |
| `level:` | `gold`, `silver`, `bronze`, `1`–`3`, `none` (no level, unscored included) or `unscored` |
| `managed:` | `ui`, `api`, `git` or `none` (discovered only) |
| `has:` / `missing:` | `owner`, `oncall`, `tier`, `runbook`, `repo`, `docs`, `chat`, `description`, `system`, `definition`, `git`, `conflicts`, `traces`, `logs`, `rum`, `monitors`, `paging`, `slos`, `dashboards`, `alerts`, `incidents`, `deploys` |

Sort by `name` (display name), `kind`, `owner`, `tier`, `level`, `score`, `requests`, `errorRate`,
`p95` or `updated`, with `-` for descending; empty values sort last. Facets (owner, tier, level,
lifecycle, system, language, source) count the current matches. **Export CSV** downloads the
matching rows with their scores and 24-hour RED metrics.

## Entity page

`/catalog/:kind/:name` has a header with the level, tier, lifecycle and owner. Responders also get
**Edit** (**Add definition** for a discovered entity) and, when the entity has an on-call service,
**Page**. Then these tabs:

- **Overview**: what it is (description, links, contacts, system, type, languages, tags), related
  entities, who is on call now (with **Page**), the last 24 hours of requests, errors and p95, the
  scorecard summary, where its definition comes from and any git conflicts to settle.
- **Health**: requests, errors and latency charts with change markers, then monitors, SLOs, open
  alerts, incidents and dashboards, over a time range (4 hours by default in the UI; the API
  defaults to 1 day and allows up to 30).
- **Dependencies**: a map of callers (left) and dependencies (right), 1 to 3 hops (at most 60 nodes),
  merging declared relations with calls seen in traces over 24 hours. Edge styles tell
  declared-and-seen, seen with ≥ 5 % errors, seen but not declared, declared but not seen, and API or
  system relations apart; the table below lists every connection. A system's map shows how its
  members call each other.
- **Scorecard**: every rule with its result and message, grouped by scorecard and level, the score
  trend and, for failing built-in rules, a link to the page that fixes them.
- **Changes**: deployment, configuration and feature-flag events, and the versions seen in traces
  (7 days by default, up to 90).
- **Definition**: Backstage or Datadog v3 YAML, with a link to the file in git.

**Page** opens an alert on the entity's on-call service (`source: catalog`, deduplicated per entity,
severity `high` by default) so it escalates like any other alert.

## Gaps and drift

**Catalog › Gaps** (`GET /catalog/gaps`) lists:

| Gap | When |
| --- | --- |
| Unowned | Seen in traces, logs or RUM without an owner (busiest first) |
| Not paged | An owned service, datastore or queue without an on-call service (deprecated ones excepted), most critical tier first |
| Orphan on-call services | On-call services no entity maps to |
| Silent | A defined service (not deprecated or experimental) with no traces in 7 days, no logs in 24 hours and no RUM application (before its first evaluation: one never seen in any telemetry) |
| Drift: undeclared | A defined service calls something in traces that its definition does not declare |
| Drift: unobserved | A declared dependency between two traced services not seen in 24 hours |
| Conflicts | Fields changed both in Opsvorn and in git |

## Create service

**Create service** (`/catalog/new`, `POST /catalog/actions/create-service`, responder) creates a
service with everything it needs in one step:

1. The definition (owner, tier, lifecycle, system, language, runbook, repo, docs, chat, tags).
2. On-call: none, an existing on-call service, or (admins only) a **new** on-call service with an
   existing escalation policy or a new one whose single step notifies the chosen users, schedules
   or channels (15-minute escalation delay).
3. Optional APM monitors on p95 latency and error rate (entry spans of the service), tagged
   `service:<name>` and `team:<owner>`, routed to the on-call service. They warn at 70 % of the
   latency threshold and half the error-rate threshold.

The result links to the new entity, on-call service, policy and monitors.

## HTTP API

All under `/api/v1/catalog`. Reads and rule previews need the viewer role; entity changes, imports,
paging, conflict resolution, evaluation and create-service the responder role (creating a new
on-call service through it needs admin); changes to rules and git sources the admin role.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/entities?q&kind&sort&limit&offset` | `{ entities, total, kinds, facets, evaluatedAt }`. `limit` defaults to 500 (max 5000); the `kinds` counts ignore `kind` and `kind:` filters |
| `GET` | `/export.csv?q&kind&sort&limit` | CSV of the matches (up to 5000 rows) |
| `POST` | `/entities` | `{ kind, name, title?, description?, owner?, tier?, lifecycle?, oncallServiceId?, system?, type?, languages?, runbookUrl?, repoUrl?, docsUrl?, chatChannel?, links?, contacts?, tags?, relations?, spec? }` → 201 |
| `GET`/`PATCH`/`DELETE` | `/entities/:kind/:name` | Detail; partial update (blank text clears); delete (refused for git and discovered entities) |
| `GET` | `/entities/:kind/:name/health?from&to` | Default 1 day, max 30 days |
| `GET` | `/entities/:kind/:name/graph?depth=1..3` | `{ root, nodes, edges }` |
| `GET` | `/entities/:kind/:name/changes?from&to` | Default 7 days, max 90 days |
| `GET` | `/entities/:kind/:name/scorecard` | Rule results, level and history |
| `GET` | `/entities/:kind/:name/definition?format=backstage\|datadog` | YAML |
| `POST` | `/entities/:kind/:name/page` | `{ summary?, details?, severity? }` (severity defaults to `high`) → `{ alertId, created, serviceId, serviceName }` |
| `POST` | `/entities/:kind/:name/conflicts/resolve` | `{ field, use: 'git' \| 'local' }` |
| `GET` | `/conflicts` | Every open conflict |
| `POST` | `/definitions` | `{ content, dryRun?, label? }` or raw text (`Content-Type: text/plain`), max 1 MB |
| `GET` | `/scorecards?days=1..90` | Levels, team rollups, rules with pass, fail and error counts, trend (default 30 days) |
| `POST` | `/scorecards/evaluate` | Gather facts and evaluate now |
| `POST` | `/scorecards/preview` | `{ expression, kinds? }` → what would pass, fail or error |
| `GET`/`POST` | `/rules` | `{ name, description?, scorecard, level: 1\|2\|3, expression, enabled?, kinds? }` (kinds default to `["service"]`) |
| `PATCH`/`DELETE` | `/rules/:id` | Any field of any rule can change; built-in rules can't be deleted (disable them instead) |
| `GET`/`POST` | `/git-sources` | `{ name, repo, branch?, path?, apiUrl?, token?, intervalMinutes?, enabled? }` |
| `GET`/`PATCH`/`DELETE` | `/git-sources/:id` | `token: ''` clears the token, omitted keeps it; after a change of repository, branch or directory the next sync runs even on the same commit. Delete returns `{ detached }` |
| `POST` | `/git-sources/:id/sync` | `{ force? }` → `{ status, commit, files, created, updated, unchanged, removed, conflicts, warnings, error }` |
| `GET` | `/gaps` | `{ unowned, noOncall, orphanOncall, silent, drift, conflicts }` |
| `POST` | `/actions/create-service` | See [Create service](#create-service) → `{ ref, oncallServiceId, oncallServiceName, escalationPolicyId, escalationPolicyName, monitorIds, monitors, definition }` |

```bash
# Critical services that nobody gets paged for, worst score first
curl -G https://opsvorn.example.com/api/v1/catalog/entities \
  -H "Authorization: Bearer $OPSVORN_TOKEN" \
  --data-urlencode 'q=tier:critical missing:oncall' --data-urlencode 'sort=score'

# Import a catalog-info.yaml (dry run first)
curl -X POST https://opsvorn.example.com/api/v1/catalog/definitions \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d "$(jq -n --rawfile c catalog-info.yaml '{content: $c, dryRun: true}')"

# A Gold rule: critical services answer in under 800 ms
curl -X POST https://opsvorn.example.com/api/v1/catalog/rules \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Critical services answer fast", "scorecard": "Acme standards", "level": 3,
       "expression": "tier != \"critical\" or apm.p95 < 800", "kinds": ["service"]}'

# Sync a GitHub repository every 15 minutes
curl -X POST https://opsvorn.example.com/api/v1/catalog/git-sources \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Platform catalog", "repo": "acme/platform-catalog", "branch": "main", "token": "'"$GITHUB_TOKEN"'", "intervalMinutes": 15}'

# Page whoever owns checkout
curl -X POST https://opsvorn.example.com/api/v1/catalog/entities/service/checkout/page \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"summary": "Checkout is returning 502s for EU users", "severity": "critical"}'
```

## UI

- **Catalog** (`/catalog`): totals (entities, average score, ownership gaps, drift and conflicts),
  facets, search, kind tabs and the table (owner, on call, level and score, 24-hour requests, errors
  and p95, where it was found). **Export CSV**, **Add entity**, **Create service**.
- **Entity** (`/catalog/:kind/:name/:tab`): see [Entity page](#entity-page). **Edit** opens the
  editor (fields, links, contacts, relations); the menu opens APM, logs and the on-call service,
  and removes definitions that do not come from git.
- **Scorecards** (`/catalog/scorecards`): daily average score and entities-by-level charts for
  30 days, levels per team with their most-failed rules, the entities that need the most work, and
  the rules grouped by scorecard with their pass, fail and error counts. Responders can **Evaluate
  now**; admins add rules (**New rule**, with a live preview of what passes), edit them, turn them
  on and off and delete custom ones.
- **Gaps** (`/catalog/gaps`), **Import** (`/catalog/import`: paste or upload, preview, import; also
  how to keep definitions in git and how to export them), **Git sources** (`/catalog/git`: one card
  per repository with its sync status, an on/off switch, **Sync** and **Force full sync** for
  admins, and the conflicts to resolve, which responders can settle) and **Create service**
  (`/catalog/new`).

## Dev script and demo

```bash
pnpm build   # once, so the server serves the web UI
PORT=4025 pnpm --filter @opsvorn/server exec tsx scripts/dev-catalog.ts
```

It runs Opsvorn in memory with the demo's people and on-call services, two hours of the demo shop's
traces and logs, a few monitors, SLOs, dashboards and deployments, imports the demo catalog and
keeps the shop sending traces. Sign in as `dev@example.com` / `opsvorn-dev-pass`.

`pnpm demo` seeds the same catalog (`scripts/demo-catalog.ts`): 5 teams, 2 systems, 2 APIs,
3 datastores, a Kafka topic and the shop's services in Backstage and Datadog v3 YAML, a custom rule
("Critical services answer fast" in an "Acme standards" scorecard) and a month of scorecard history.
Every gap has an example: the shop's `recommendations` service has no definition (unowned);
`order-worker`, `catalog` and `elasticsearch` are owned but page nobody; `fraud-check` sends no
telemetry (silent); the Stripe, PayPal and SendGrid calls are not declared and the declared
search → catalog call never happens (drift). `search` has no on-call annotation and is matched to
the "Search" on-call service by name, and `legacy-inventory` is deprecated.

## Limits and known gaps

- Git sources read GitHub and GitHub Enterprise only (no GitLab or Bitbucket), and the URL is not
  restricted to public hosts (git sources are admin-only).
- On-call is not inherited from the owning team; set it on each entity.
- Datastore and queue names must match the peer names APM reports (`postgresql:shop`) for traces to
  attach to them.
- Kinds with few rules reach Gold easily (systems and APIs need only an owner and docs by default).
- No software composition analysis, cost or security rules, and no public scorecard badges.
- On-call services that no entity maps to are listed only under **Gaps**, not in the catalog.
- Services found only in logs join the catalog at the next scorecard evaluation (every 5 minutes).
- The demo's month of scorecard history is generated, not recorded.
- Very wide dependency maps (3 hops around a hub) are scaled down to 75 % and then scroll.
