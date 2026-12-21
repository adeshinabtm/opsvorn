# Research notes

Before building Vigil we read the source of the two open-source tools it combines. We wanted to keep what makes each one good and fix what users run into at scale.

| Project | Version studied | License | What it is |
|---|---|---|---|
| [Uptime Kuma](https://github.com/louislam/uptime-kuma) | `master` @ `345293f` (2026-12-11), package version 3.0.0-beta.4 | MIT | Self-hosted uptime monitoring and status pages |
| [GoAlert](https://github.com/target/goalert) | `master` @ `1337df7` (2026-12-07) | Apache-2.0 | On-call scheduling, escalation and paging |

Vigil contains no code from either project. Both are permissively licensed, but Vigil is a clean TypeScript implementation, and its design notes below describe ideas, not copied code.

---

## Uptime Kuma

### How it works

- **Stack:**
  - An Express + Socket.IO server with a Vue 3 single-page app.
  - Storage is SQLite or MariaDB (knex + redbean-node), with `better-auth` for accounts, 2FA and API keys.
  - The UI receives everything (heartbeats, monitor list, uptime) over the socket rather than through a REST API.
- **Scheduling:** each monitor runs its own `setTimeout` "beat" loop inside the single Node process. A beat:
  1. runs the check;
  2. applies `upsideDown`;
  3. counts retries against `maxretries`, so the status goes `PENDING` before `DOWN`;
  4. uses `retryInterval` while retrying and `resendInterval` for reminders;
  5. stores a heartbeat row and pushes it to the UI.
- **Statistics:** raw heartbeats plus minutely, hourly and daily aggregate tables, which make the 24h, 30d and 1y uptime cheap to read.
- **Monitor types:**
  - 27 pluggable `monitor-types/` modules: DNS, gRPC, MQTT, SNMP, SMTP, SIP, databases (Postgres, MySQL, MSSQL, MongoDB, Redis, Oracle), RabbitMQ, a real-browser check, game servers, Tailscale, Globalping and more.
  - Built-in HTTP, keyword, JSON-query, push and Docker monitors.
  - A small conditions language for some types.
- **Notifications:** 114 provider modules. This is Kuma's best-loved feature: almost any chat tool, push service or SMS gateway is supported.
- **Status pages:** public pages per slug with groups of monitors, incidents (a pinned message), maintenance, custom domains, badges, and a bar of each monitor's last 100 heartbeats with its 24-hour uptime.
- **Maintenance:** manual, single window, recurring interval, weekday, day of month and cron strategies, with time zones.

### What users run into

| Limitation | Effect |
|---|---|
| One process owns every timer | No high availability. Restarts drop in-flight checks. Hundreds of monitors at short intervals compete for one event loop. |
| Checks run from one place | A network blip at the monitoring host looks like an outage. There is no quorum across locations. |
| Notifications are fire-and-forget per monitor | No on-call schedule, escalation, acknowledgement or "who was paged and did they answer". |
| HTTP checks are single requests | No multi-step API tests, variable extraction or structured assertions beyond JSON-query conditions. |
| Socket-first UI | Automating or managing monitors as code is awkward without a stable REST API. |
| No SLOs or error budgets | Uptime percentages, but no burn-rate alerting. |

---

## GoAlert

### How it works

- **Stack:**
  - A Go monolith on Postgres, with a GraphQL API (`graphql2`) and a React UI.
  - Everything important is a row in Postgres, which is what makes it reliable.
- **Engine:** a cycle (by default every 5 seconds) that runs a set of managers: `escalationmanager`, `npcyclemanager` (notification-policy cycles), `statusmgr`, `rotationmanager`, `schedulemanager`, `heartbeatmanager`, `cleanupmanager`, `message` (the durable outbox), `verifymanager`, `signalmgr`, `metricsmanager` and `compatmanager`.
- **Running several instances:**
  - Instances coordinate through `processinglock`, a versioned Postgres lock per manager, so only one instance does each kind of work.
  - `swo` performs a live switchover to a new database without downtime.
- **Alerts:**
  - `triggered` → `active` (acknowledged) → `closed`.
  - Deduplicated by a key; when none is given it is derived as `auto:1:` plus a SHA-512 hash of the summary and details.
  - Acknowledging stops escalation for that alert.
- **Escalation policies:** ordered steps with delays and a repeat count. Targets are users, schedules, rotations and channels.
- **People:**
  - Each user has contact methods (SMS, voice, email, webhook, Slack DM) and notification rules ("SMS immediately, call after 5 minutes").
  - Contact methods must be verified.
  - Messages are bundled when many alerts fire at once and throttled per destination.
- **Schedules:**
  - Rotations (hourly, daily or weekly handoffs, time-zone aware).
  - Schedule rules with day and time restrictions.
  - Overrides (add, remove or replace), temporary schedules, and iCal subscriptions (`calsub`).
- **Integrations:** integration keys of type `generic`, `grafana`, `prometheusAlertmanager`, `site24x7`, `email` (an inbound SMTP server) and `universal` (configurable rules). There are also heartbeat monitors for cron-style jobs.
- **Two-way paging:** reply to an SMS with a code to acknowledge or close; key presses on voice calls; Slack interactive buttons.
- **`remotemonitor`:** a separate tool that tests GoAlert itself end to end. It creates alerts and checks that the SMS actually arrives.

### What users run into

| Limitation | Effect |
|---|---|
| No probes | GoAlert only pages; something else has to detect the outage. Most teams run Uptime Kuma, Prometheus or a SaaS tool next to it and wire them together. |
| No status pages or incident communication | Telling customers about an outage needs another product. |
| No SLOs, uptime history or telemetry | No "how reliable was this service last month?" |
| Heavy operational footprint for small teams | GraphQL, Go and Postgres are fine at scale but a lot of setup for a 5-person team that only wants "check my API and call me". |

---

## What Vigil keeps, changes and adds

| Area | From Uptime Kuma | From GoAlert | Vigil |
|---|---|---|---|
| Detection | Many check types, retries before down, push monitors | Heartbeats | Checks from several locations with **quorum** (`minFailingLocations`), failure and recovery thresholds, retry interval, stale-location handling, dependencies |
| Synthetic tests | Real-browser monitor (screenshot, keyword) | – | **Multi-step API tests** with variables and JSON-path assertions. **Browser journeys** made of declarative steps or a script, with screenshots and LCP and CLS web vitals. A W3C `traceparent` on every HTTP and API check. |
| Where checks run | The server only | – | The server plus **outbound-only runners** for private networks and other regions. Results are only accepted for jobs leased to that runner's location. |
| Paging | Notifications only | Escalation policies, schedules, overrides, notification rules, bundling, throttling, two-way SMS and voice | The same model, wired directly to monitors. Signed ack and resolve links that need a confirmation click, so mail scanners can't acknowledge alerts. |
| Alert intake | – | Generic, Grafana, Alertmanager, site24x7, email, universal | Generic JSON or form, **PagerDuty Events v2-compatible** `/v2/enqueue`, Alertmanager, Grafana, plus a **Kuma-compatible push URL** to make migration easy |
| Reliability targets | Uptime percentages | – | **SLOs** with error budgets and multi-window burn-rate alerts (14.4× over 1h and 5m) |
| Communication | Status pages, incidents, maintenance | – | Status pages that show live component state and maintenance, and incidents with timestamped updates (investigating → resolved) that can link to the alert behind them |
| Operations | SQLite or MariaDB, one process | Postgres, multi-instance | Embedded PGlite for one binary-like process, or Postgres with **leader election** for HA. Prometheus `/metrics`, an audit log, monitors-as-code import and export (YAML/JSON, dry run) and a REST API with scoped API keys. |

## Ideas we considered but deferred

They're tracked in [ROADMAP.md](ROADMAP.md):
- Telemetry ingest (OpenTelemetry metrics, logs and traces) to close the gap with Datadog.
- A paging canary in the spirit of GoAlert's `remotemonitor`.
- Slack interactive acknowledgements and mobile push apps.
- A durable, Postgres-backed runner queue.
- More check types, catching up with Kuma's long tail (databases, gRPC, MQTT, SMTP, WebSocket).
