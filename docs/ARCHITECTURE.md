# Opsvorn architecture

Opsvorn is a single TypeScript service. One process serves the REST API and the React UI and runs the background engine. Optional remote runners execute checks from other networks. State lives in Postgres, or in embedded PGlite, which is Postgres compiled to WebAssembly and gives the same SQL and schema in a single process.

```mermaid
flowchart LR
  subgraph clients[Clients]
    UI[React UI]
    CLI[API keys / CI / Terraform-like YAML]
    Tools[Alertmanager · Grafana · PagerDuty clients · cron jobs]
  end
  subgraph opsvorn[Opsvorn server]
    API[Fastify API<br>/api/v1]
    SSE[SSE stream]
    ENG[Engine loops]
    CHK[Local checks<br>http · tcp · dns · ping · tls · api]
    BRW[Browser worker<br>child process + Chromium]
    Q[Runner job queue]
    NP[Notification providers]
  end
  DB[(Postgres / PGlite)]
  R1[Runner eu-west]
  R2[Runner on-prem]
  Dest[Slack · SMS · voice · email · push · webhooks]

  UI --> API
  CLI --> API
  Tools -->|integration keys| API
  UI <-.-> SSE
  API --> DB
  ENG --> DB
  ENG --> CHK
  ENG --> BRW
  ENG --> Q
  R1 -->|long-poll /runner/poll| Q
  R2 -->|results /runner/results| API
  ENG --> NP --> Dest
```

## Source layout

| Path | Responsibility |
|---|---|
| `apps/server/src/app.ts` | `createOpsvorn()`. Builds the config, database, context, Fastify app, engine and static UI hosting. Used by `index.ts` and by the tests. |
| `src/index.ts`, `src/config.ts` | The process entry point. Loads `.env` (variables already in the environment win), validates settings so a bad value stops startup with a clear message, and shuts down gracefully on SIGINT or SIGTERM. |
| `src/api/*` | One route module per area. `helpers.ts` holds zod parsing, the audit helper and shared schemas. |
| `src/auth/` | Sessions, API keys, roles (`requireRole`) and CSRF checks. |
| `src/search/`, `apps/web/src/components/command/` | Global search (pluggable providers and matchers over an in-process index), the ⌘K command palette, favorites, recent pages, saved views, shortcuts and the getting-started checklist. See [search-and-navigation.md](search-and-navigation.md). |
| `src/engine/*` | The background work: scheduler, ingest and evaluation, alerts, escalation, on-call, dispatcher, heartbeats, maintenance, SLOs and cleanup. |
| `src/checks/*` | Check implementations and their zod config schemas (`configSchemas`). They're pure functions returning a `RunOutcome`, so the server and runners share them. |
| `src/shared/protocols.ts` | Declarative specs for every protocol monitor type (fields, defaults, secrets, help) that drive the editors, validation and [monitor-types.md](monitor-types.md). |
| `src/notebooks/*` | Notebooks: cells resolved against telemetry, snapshots, templates, comments, presence, share links and weekly reports. See [notebooks.md](notebooks.md). |
| `src/dashshare/*` | Dashboard sharing: version history and restore (deleted dashboards too), public, password and invite-only links and embeds (`/share/d/:token`), scheduled reports and graph snapshots. See [dashboard-sharing.md](dashboard-sharing.md). |
| `src/notify/*` | Provider registry (field metadata, validation and `send`) and message builders. |
| `src/notify/channels/*` | The notification channel catalog: 83 channel definitions on top of the built-in providers, the template language, live previews, tests and delivery health. See [notification-channels.md](notification-channels.md). |
| `src/telemetry/packs/*` | The integrations catalog: pack definitions, detection, install and integration health. See [integrations.md](integrations.md). |
| `src/runner/` | `queue.ts` is the server-side job queue. `agent.ts` is the runner CLI. |
| `src/flags/` | Feature flags: OpenFeature/OFREP evaluation, SDK keys and the JavaScript SDK, approvals, guarded rollouts, exposures, experiments and hygiene. See [feature-flags.md](feature-flags.md). |
| `src/assistant/*` | The AI assistant: model providers, the tool-using agent, investigations, summaries and the MCP server at `/mcp`. See [assistant.md](assistant.md). |
| `src/workflows/*` | Workflow automation: engine, triggers, actions and connections. See [workflows.md](workflows.md). |
| `src/telemetry/datastreams/` | Data Streams Monitoring: pathways derived from messaging spans, Datadog `pipeline_stats` intake, consumer lag in offsets and seconds, and DSM monitors. See [data-streams.md](data-streams.md). |
| `src/security/appsec/*` | Application security: dependency scanning against OSV, the license policy, the API inventory, attack detection and the edge denylist, IaC and secret scans. See [security/appsec.md](security/appsec.md). |
| `src/telemetry/network/` | Network monitoring: NetFlow, IPFIX and sFlow collectors, SNMP polling and traps, discovery and path tests. See [telemetry/network.md](telemetry/network.md). |
| `src/appbuilder/*` | App builder: internal apps from components, queries and actions, the expression language, JavaScript sandbox, approvals and templates. See [app-builder.md](app-builder.md). |
| `src/db/` | Drizzle schema and client (node-postgres or PGlite). Migrations are in `apps/server/drizzle/`. |
| `src/telemetry/catalog/` | Software catalog and scorecards: entities from definitions, git and telemetry, scorecard rules and gaps. See [telemetry/catalog.md](telemetry/catalog.md). |
| `src/telemetry/certs/`, `src/api/certificates.ts` | Certificates & Domains: TLS scans and grading, expiry and trust alerts, RDAP domain checks and the CT watch. See [certificates.md](certificates.md). |
| `src/fleet/`, `src/api/fleet.ts` | Fleet automation: the inventory of collectors, agents, runners, SDKs and shippers, the OpAMP server, configuration templates, staged rollouts, SDK remote configuration, drift and health rules. See [fleet.md](fleet.md). |
| `src/telemetry/cost/` | Cloud cost management: billing imports and sources, allocation, budgets, anomalies, unit economics and the observability bill. See [telemetry/cost.md](telemetry/cost.md). |
| `src/telemetry/optimization/`, `src/api/optimization.ts` | Resource optimization (rightsizing): container request and limit recommendations with OOM and throttling guardrails, HPA and replica suggestions, idle workloads and nodes, bill-priced savings, patch, Helm, VPA and pull-request output, and post-apply verification that pages and reverts. See [optimization.md](optimization.md). |
| `src/telemetry/metering/`, `src/api/usage.ts` | Usage and metering of Opsvorn itself: hourly usage per product with team and tag attribution, the price list, estimated bill and forecast, budgets and usage anomalies, and Metrics without Limits (tag configurations, series caps, cardinality and unused metrics). See [usage-and-metering.md](usage-and-metering.md). |
| `src/telemetry/gpu/`, `src/api/gpu.ts` | GPU & AI infrastructure: DCGM and nvidia-smi intake, the GPU inventory with XID and ECC health that pages, idle-GPU cost per team, vLLM/TGI/Triton serving and training-job stragglers. See [gpu-monitoring.md](gpu-monitoring.md). |
| `src/security/siem/*` | Cloud SIEM: detection rules over logs, security signals that page on-call, threat intel, suppressions and the audit log forwarder. See [security/siem.md](security/siem.md). |
| `src/agent/workload/*`, `src/security/workload/*` | Workload protection: the agent's watch over programs, files, ports and kernel modules, and the overview of the machines. Its rules are part of the SIEM. See [security/workload.md](security/workload.md). |
| `src/security/code/*`, `src/api/codesec.ts`, `tools/opsvorn-scan/` | Code Security: SAST with taint tracking, secret detection, SARIF import and export, the findings lifecycle, the CI gate, runtime context from APM and alerts. See [code-security.md](code-security.md). |
| `src/telemetry/dbm/` | Database Monitoring: PostgreSQL collectors, explain plans, recommendations and data monitors. See [telemetry/dbm.md](telemetry/dbm.md). |
| `src/telemetry/pipelines/` | Observability pipelines at the ingest edge: Sensitive Data Scanner, ingest pipelines, quotas, archives, rehydration and forwarding. See [Pipelines](telemetry/pipelines.md). |
| `src/cases/*` | Case management and incident collaboration: projects, SLAs, rules, Jira and ServiceNow ticket sync, Slack channels, Teams cards and video bridges. See [cases.md](cases.md). |
| `src/telemetry/genmetrics/`, `src/api/genmetrics.ts` | Generated metrics: counts and distributions from 100% of ingested logs, spans and RUM events (before exclusion filters and sampling), with a cardinality guard, previews on stored data and backfills. See [generated-metrics.md](generated-metrics.md). |
| `src/telemetry/replay/` | Session Replay: the browser recorder, segment intake and storage, player queries and heatmaps ([docs](telemetry/replay.md)). |
| `src/telemetry/dataobs/*` | Data observability: OpenLineage and dbt intake, runs as traces, lineage and impact, data monitors and warehouse checks. See [data-observability.md](data-observability.md). |
| `src/gitops/` | Configuration as code: the resource-kind registry, YAML plans and applies, drift, Git sources, export, importers, JSON Schema and OpenAPI. See [config-as-code.md](config-as-code.md). |
| `src/security/posture/*` | Cloud security posture management: collectors over a pluggable cloud API transport, rules, findings, compliance, identity risks, attack paths and IaC scanning. See [cloud-security.md](cloud-security.md). |
| `src/telemetry/mobile/`, `src/api/mobile.ts` | Mobile RUM and crash reporting: the Datadog-compatible mobile intake (`/api/v2/rum`, `/api/v2/srcmap`), symbolication (source maps, R8 mappings, dSYMs, ELF), crash issues, vitals, release health and crash-free monitors. See [mobile.md](mobile.md). |
| `src/telemetry/errors/*`, `src/api/errortracking.ts` | Unified error tracking. One issue inbox fed by APM, RUM, logs, mobile and Sentry SDKs (store and envelope endpoints). Covers grouping and fingerprint rules, merge and unmerge, regressions, release health, suspect commits, ownership, and alert rules that page. See [error-tracking.md](error-tracking.md). |
| `src/telemetry/explorer/`, `src/api/explorer.ts` | Data explorer: the SELECT-only SQL dialect compiled to one parameterized, time-bounded, row-capped READ ONLY statement over telemetry and on-call data; reference tables, materialized views, scheduled reports and SQL monitors that page. See [data-explorer.md](data-explorer.md). |
| `src/telemetry/cloudmap/`, `src/api/cloudmap.ts` | Cloud map: the resource catalog (sources, snapshots, diffs into change events), the server-side layout engine, overlays, infrastructure rules and saved diagrams. See [cloud-map.md](cloud-map.md). |
| `src/plugins/*` | Plugins: the manifest, signed `.vgp` packages, the worker/vm sandbox and host API, install, review and rollback, registries, and the plugin check type, channel types, data sources, panels and workflow actions. See [plugins.md](plugins.md). |
| `apps/web/` | React 19 SPA (TanStack Query, react-router, Tailwind, recharts). Built by Vite and served by the API process. |
| `src/telemetry/analytics/` | Product analytics: Segment-compatible intake, identity merging, insights, funnels with drop-off explanations, retention, paths, experiments, people, segments and product monitors. See [docs/product-analytics.md](product-analytics.md). |

## The engine

The engine is a set of named loops. Each loop runs its function, waits its interval and runs again. A loop never overlaps with itself, and `trigger(name)` wakes it early: for example, creating an alert wakes the dispatcher immediately.

| Loop | Interval | Leader only | What it does |
|---|---|:-:|---|
| `leader` | 15s | – | Gets or keeps the Postgres advisory lock. With PGlite, this instance is always the leader. |
| `maintenance` | 30s | – | Refreshes the in-memory cache of active maintenance windows. |
| `runners` | 30s | – | Expires runner jobs nobody picked up (after 5 min) and leases that never reported back (after the timeout plus 2 min). |
| `scheduler` | 1s | ✅ | Finds due monitors and runs local checks in a bounded pool (`OPSVORN_MAX_CONCURRENT_CHECKS`, with browsers limited separately). Enqueues remote-location jobs. |
| `heartbeat` | 5s | ✅ | Records a `down` result for heartbeat monitors whose interval plus grace has passed without a ping. |
| `escalation` | 5s | ✅ | Advances alerts whose `nextEscalationAt` has passed. |
| `dispatcher` | 2s | ✅ | Claims due notifications (`FOR UPDATE SKIP LOCKED`), bundles, sends, retries. Loops immediately while a backlog remains. |
| `slo` | 60s | ✅ | Brings SLO points and statuses up to date, runs the alert and error-budget policies (pages, tickets, release freezes) and ends expired freezes. See [SLOs](slos.md). |
| `cleanup` | 1h | ✅ | Applies retention. Raw check results go after `OPSVORN_RETENTION_DAYS`. Screenshots and finished notifications go after at most 30 days. Monitor events, daily stats and the audit log are kept for about a year. Alerts and their timelines are kept as incident history. |

### High availability

With `DATABASE_URL`, any number of instances can share one database:
- Each instance tries `pg_try_advisory_lock(<constant>)` on a dedicated connection. The holder is the leader and runs every leader-only loop.
- If the leader dies, Postgres releases the session lock and another instance takes over on its next `leader` tick, within about 15 seconds.
- A new leader first resets notifications stuck in `sending` back to `pending`, so a crash mid-send causes at most a duplicate, never a lost page.
- Followers serve the UI and API. Writes go to the shared database, so they're consistent.

Two things are still per-process:
- **The runner job queue.** Followers answer `/api/v1/runner/*` with 503 so runners retry until they reach the leader. `GET /api/v1/health?leader=1` lets a load balancer route that path to the leader.
- **The live event bus behind `/api/v1/stream`.** UI clients connected to a follower don't receive the leader's live events and only see changes when the UI refetches.

Both are roadmap items: a Postgres-backed queue and a `LISTEN/NOTIFY` bridge for the bus.

## From check to page

```mermaid
sequenceDiagram
  participant S as Scheduler
  participant C as Check (local or runner)
  participant I as ingestResult
  participant E as Evaluator
  participant A as Alerts
  participant X as Escalation
  participant D as Dispatcher
  S->>C: run monitor at each location
  C->>I: RunOutcome {status, latency, message, details, artifact}
  I->>I: store check_result, update per-location state (thresholds)
  I->>E: evaluate monitor across locations
  E-->>I: up / degraded / down (+ reason)
  I->>A: on DOWN: createAlert(service, dedup "monitor:<id>")
  A->>X: processEscalation (step 0 now)
  X->>D: notifications rows (per user rule delay, per channel)
  D->>D: claim → bundle → provider.send → retry/backoff
  I->>A: on recovery: resolveMonitorAlerts (if autoResolve)
```

### 1. Running checks

- Each monitor has a list of locations; an empty list means the server's own location. Heartbeat monitors use one virtual location, `push`.
- For each location the scheduler either runs the check in-process or enqueues a job for that location's runner.
- HTTP and API checks send a W3C `traceparent` header unless the monitor sets one. This lets a failing probe be matched to the backend trace it caused.
- Browser checks run in a forked Node child process (`browser-worker.mjs`) that launches Chromium through `playwright-core`. The child is killed when the timeout passes, so a hung page can't leak into the server process.
- Screenshots are stored as artifacts in `OPSVORN_DATA_DIR/artifacts` and served at `/api/v1/artifacts/:name`.

### 2. Per-location state (`monitor_location_state`)

- Every result updates consecutive failure and success counters for its (monitor, location) pair.
- A location only becomes `down` after `failureThreshold` consecutive failures, and only becomes `up` again after `recoveryThreshold` consecutive successes. A brand-new location starts `pending`.
- While a location is failing but hasn't crossed the threshold, the next check runs after `retryIntervalSeconds` instead of the full interval, if that is sooner.

### 3. Evaluating the monitor (`engine/evaluator.ts`)

The evaluator combines the location states into one monitor status:
- **Stale locations are ignored.** A location is stale when it hasn't reported for `max(3 × interval, interval + 2 min)`, for example because its runner is offline.
- **Quorum:** the monitor is `down` when at least `min(minFailingLocations, number of fresh locations)` locations are down.
- **Degraded:** if the monitor isn't down and the average of the latest latencies from its up locations exceeds `degradedThresholdMs`, the monitor is `degraded`.
- **Maintenance:** an active maintenance window wins over everything. The status becomes `maintenance` and no alerts fire.
- **Dependencies:** if any monitor in `dependsOn` is down, the transition is recorded but nobody is paged.

Every result is added to `monitor_daily_stats`, which feeds the uptime bars and SLOs, and is published on the live stream. A status change also writes a `monitor_events` row.

### 4. Alerts (`engine/alerts.ts`)

- `createAlert` deduplicates on (service, dedup key) among unresolved alerts. A repeated trigger increments `dedupCount` instead of opening a new alert.
- Before a new alert pages, the paging layer (`paging/`) applies routing rules, smart grouping, urgency and support hours. It also owns inbound sources, contact verification, delivery receipts, the paging canary, hotlines and the noise report. See [paging.md](paging.md).
- Monitor alerts use the dedup key `monitor:<id>`. Integration events use the key the sender provides. When there isn't one, the key is `auto:` plus a hash of the summary and details.
- If the service is in maintenance mode, the alert is still recorded but paging waits until the maintenance ends.
- Separately from paging, a monitor's own channels (`channelIds`) receive down, recovery and degraded messages, and a reminder every `renotifyMinutes` while it stays down.
- Every state change is appended to `alert_logs`, which is the alert's timeline: `created`, `escalated`, `notified`, `notification_failed`, `acknowledged`, `resolved`, `note` and so on.
- Acknowledging or resolving an alert clears `nextEscalationAt` and cancels the alert's pending notifications.

### 5. Escalation (`engine/escalation.ts`)

- Step 0 runs immediately.
- Each step resolves its targets to users: direct users, whoever is on call now for each schedule, and channels.
- Each step's `delayMinutes` is the time to wait before the *next* step.
- A step that reaches nobody (nobody on call, no verified or quiet contact method, every channel disabled or skipped) logs `escalation_skipped` and moves to the next step at once instead of waiting its delay. Each pass still counts, so the policy is exhausted after at most steps × (repeat + 1) steps, and `escalation_exhausted` says so when no step paged anyone.
- After the last step, the policy starts again from the first step `repeat` times. After that it logs `escalation_exhausted` and stops.
- For each paged user, Opsvorn reads their notification rules and inserts one `notifications` row per rule, scheduled at `now + rule.delayMinutes`. A user without rules gets every contact method immediately.

### 6. Delivery (`engine/dispatcher.ts`)

- **Claiming:** rows are claimed with `FOR UPDATE SKIP LOCKED` and moved to `sending`.
- **Bundling:** several alerts due for the same destination at once go out as one bundled message.
- **Retries:** a failed send is retried after 20 seconds and again after 40 seconds, so there are 3 attempts in total. Each failure is written to the alert's timeline.
- **Throttling:** SMS and voice are limited to one message per number every 60 seconds; later messages are rescheduled.
- **Ack links:** messages carry links signed with HMAC over `{action, alertId, userId, exp}`. Opening a link shows a confirmation page, and only the POST from that page acts, so mail scanners that prefetch links can't acknowledge alerts.
- **Replies:** each SMS lists short per-recipient codes (`1=#4211`), so you reply `1a` to acknowledge, `1c` to close or `1e` to escalate (`ack 1` and `1 ack` work too, and `aa`/`cc` act on everything you were paged for). A number that isn't a code sent in the last 24 hours is read as an alert id. During a call, 4 acknowledges, 6 resolves and 8 escalates. Both are verified with Twilio's request signature, and the sender's number must belong to a user. Email replies and Slack buttons are described in [paging.md](paging.md#responding-to-pages).

## On-call calculation (`engine/oncall.ts`)

A schedule has ordered **layers**. Each layer has:
- a rotation type: hourly, daily or weekly, with a shift length;
- a start time and time zone;
- an ordered list of users;
- optional restrictions, for example Monday–Friday 09:00–17:00, which can cross midnight.

Shift boundaries are computed with Luxon in the layer's time zone, so a daily 09:00 handoff stays at 09:00 local time across DST changes.

For any instant:
1. Each layer picks the user whose shift contains that instant, provided the instant also falls inside the layer's restrictions.
2. The **topmost** layer with someone on call wins (the same precedence as PagerDuty and Datadog).
3. **Overrides** are applied on top:
   - `replace` substitutes one user, or everyone.
   - `add` puts someone extra on call.
   - `remove` takes someone off.

`computeSchedule(schedule, overrides, from, to)` builds the shifts for a range and merges adjacent shifts of the same person. Its output drives the timeline UI and the iCal feed. `onCallAt(schedule, overrides, at)` answers "who is on call right now?" for escalations.

## Runner protocol

Runners hold one outbound HTTPS connection to the server and never need inbound ports.

```mermaid
sequenceDiagram
  participant R as Runner (vgr_ token)
  participant S as Opsvorn leader
  loop forever
    R->>S: POST /api/v1/runner/poll {max, waitMs: 25000}
    Note over S: blocks until a job is queued for this location or waitMs passes
    S-->>R: {location, jobs[]} (each job leased to this location)
    R->>R: runCheck(type, config) concurrently
    opt browser checks
      R->>S: POST /api/v1/runner/artifacts {jobId, ext, base64}
      S-->>R: {name} (the step names it in its result)
    end
    R->>S: POST /api/v1/runner/results {results[{jobId, outcome}]}
    S-->>R: {accepted, rejected}
  end
```

- The token is hashed with SHA-256 at rest. The **location is derived from the token**, never from the request body.
- A result is only accepted if its `jobId` is currently leased to that same location. A leaked runner token therefore can't forge results for monitors that aren't assigned to its location.
- Step screenshots and visual-diff images of a browser check go to `/runner/artifacts` while the runner holds its lease. The server accepts only JPEG or PNG bytes, at most 8 MiB each and 200 per job; nothing is accepted once the result is in or the lease expires. Unreferenced uploads age out with the artifact cleanup.
- The server hands out at most one outstanding job per (monitor, location).
- Leases expire after the job's timeout plus 2 minutes. The agent stops retrying a result after about 2 minutes, because the server would reject it as stale.
- Runner jobs include the monitor's config, secrets in headers included. Treat runner hosts as trusted infrastructure.

### Long-running tasks (`runner/tasks.ts`)

Load tests, RPA bots and synthetic test suites run for minutes or hours and stream progress, so they don't fit the check job model. They use a separate task protocol on the same connection.

- **Owners** register a sink once (`registerTaskSink(kind, { onStart, onProgress, onLog, onResult })`), then call `enqueueTask(ctx, { kind, key, name, locationId, payload, timeoutMs })` and `cancelTask(ctx, id)`. The `key` is the owner's run id; only one live task per kind and key is allowed.
- **Handlers** (`TASK_HANDLERS`: `loadtest/handler.ts`, `rpa/handler.ts`, `telemetry/synthetics/handler.ts`, `chaos/handler.ts`) get `io.progress`, `io.log` and an abort `io.signal`, and resolve with a JSON result. The same handler runs in two places:
  - inside the server, for the built-in location, with at most `LOCAL_CONCURRENCY` tasks per kind at once;
  - on a private location's runner, for that location.
- **Runners** opt in by sending `tasks: <free slots>` in their poll, controlled by `OPSVORN_RUNNER_TASK_CONCURRENCY` (default 2; 0 turns tasks off). The poll reply then also carries `tasks[]` to start and `cancel[]` ids to abort. Runners report progress, logs, a heartbeat every 20 seconds and the final result to `POST /api/v1/runner/task-events`, whose reply lists any `cancel` and `rejected` ids. Older runners that don't send `tasks` never receive any.
- **Expiry.** The server fails a remote task as `lost` when:
  - no runner picks it up within 10 minutes;
  - its runner is silent for 90 seconds;
  - the server shuts down.

  A task that overruns its timeout by more than a minute becomes `timed_out`.
- **Leader only.** Tasks live in the leader's memory, like the job queue, so owners persist their own run records. On startup, owners should mark records still marked running as failed.
- **RPA** runs one task per run segment; an approval pause ends a segment and the decision starts the next. See [rpa.md](rpa.md#locations).

Synthetic API, browser and mobile app tests, CI batches, the live recorder and visual baselines are described in [synthetics.md](synthetics.md).

Load tests use this seam (kind `loadtest`): see [Load testing](load-testing.md#distributed-runs-and-private-locations) for how a run is split across locations, watched and recovered.

Chaos experiments run their faults as `chaos` tasks; [chaos.md](chaos.md) covers them, along with fire drills, game days and the resilience score.

## Data model

The core platform uses the tables below. Each feature area (telemetry, synthetics, load testing, analytics and the rest) adds its own tables in a marked section of `src/db/schema.ts`; its doc describes them.

| Area | Tables |
|---|---|
| Identity | `users`, `api_keys`, `contact_methods`, `notification_rules`, `audit_log`, `settings` |
| Paging | `services`, `integration_keys`, `escalation_policies`, `escalation_steps`, `schedules` (layers stored as JSON), `schedule_overrides`, `alerts`, `alert_logs`, `notifications`, `channels` |
| Monitoring | `monitors`, `locations`, `monitor_location_state`, `check_results`, `monitor_daily_stats`, `monitor_events`, `maintenance_windows`, `slos` |
| Communication | `status_pages` (components stored as JSON), `incidents`, `incident_updates`, plus the status page subscriber, event, delivery, maintenance and analytics tables (see [Status pages](status-pages.md#data-model)) |

Notes:
- **Results** are stored raw in `check_results`, together with any details such as assertion results, step timings and vitals, for `OPSVORN_RETENTION_DAYS`. `monitor_daily_stats` keeps per-day up and total counts, so 90-day uptime bars and SLO windows don't scan raw results.
- **Secrets** such as the instance secret, SMTP and Twilio settings live in `settings`. Secret fields are masked whenever they're returned by the API.
- **Migrations** are generated by drizzle-kit from `src/db/schema.ts` and applied automatically at startup on both drivers.

## API conventions

- All endpoints are JSON under `/api/v1`. Errors look like `{ "error": "message" }`, with a proper status code (400 validation, 401, 403, 404, 409 conflict, 429 rate limit, 503).
- Request bodies are validated with zod. Each monitor type's config has its own schema, and errors name the field, for example `port: Too big`. Unknown config keys are dropped.
- Every write by a user is recorded in `audit_log` with the actor, action, target, optional metadata and the request context (IP, user agent and whether it came from a session, an API key or SCIM).
- **Authentication** is checked in this order:
  1. The session cookie, which is subject to CSRF origin checks.
  2. `Authorization: Bearer vgl_…` API keys, whose effective permissions are the owner's, limited to the key's role and, when set, its scopes and IP allowlist.
  3. Endpoint-specific tokens: SCIM tokens (`vgs_…`), runner tokens (`vgr_…`), integration keys, heartbeat tokens, signed ack links and iCal tokens.
- **Identity, permissions and audit** (SSO, SCIM, teams, custom roles, scoped keys, service accounts, 2FA and audit streaming) are described in [platform.md](platform.md).

## Testing strategy

- **Unit tests** (`apps/server/test/*.test.ts`) cover:
  - the evaluator state machine and quorum;
  - assertions and JSON paths;
  - maintenance windows and cron;
  - on-call shift math, including DST and overrides;
  - crypto, templates and Twilio signatures.
- **API integration tests** (`test/api.test.ts`) run the real Fastify app against in-memory PGlite with the engine disabled, then drive escalation by hand, so timing doesn't make the tests flaky. They cover RBAC, CSRF, privilege escalation, escalation and repeat, dedup, notification-rule delays, schedules and overrides, integrations, ack links, the runner leader guard and the maintenance shown on public status pages.
- **The smoke test** (`scripts/smoke.ts`) boots a real server with the engine running, plus a local HTTP target it can break on purpose. It walks 16 flows end to end, on PGlite or on Postgres when `DATABASE_URL` is set: setup, monitor up and down, a page with ack links, auto-resolve, PagerDuty and Alertmanager intake, heartbeats, status pages, a runner, maintenance, SLOs, metrics and API keys.
- **The demo** (`scripts/demo.ts`, `pnpm demo`) is not a test, but it exercises every check type, paging through webhooks and SLO burn alerts against a local fake shop. It seeds 90 days of history straight into the database, so it's also the quickest way to see the UI with realistic data.
