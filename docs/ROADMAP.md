# Original roadmap

This is the original planning backlog, not a release checklist. Several items below have since been implemented, including telemetry ingestion, incident management, paging canaries, two-factor sign-in and OIDC. See the [private launch scope](../README.md) for the current distinction between launch and preview.

## 1. Scale and reliability of Opsvorn itself

- **Durable runner queue in Postgres** (`FOR UPDATE SKIP LOCKED` leases). Any instance could then serve runners, which removes today's requirement to route `/api/v1/runner/*` to the leader, and queued jobs would survive restarts.
- **Cross-instance live updates.** Bridge the in-process event bus over Postgres `LISTEN/NOTIFY`, so UI clients on any instance see live results.
- **Runner fleet health.**
  - Last-seen time and version for each location.
  - An alert when a location stops polling (stale locations are already excluded from quorum, but nobody is told).
  - One-click token rotation.
- **Paging canary** inspired by GoAlert's `remotemonitor`. Periodically page a test contact through each provider and alert if delivery or acknowledgement breaks: the "who watches the watcher" check.
- **Sharded scheduling** for very large monitor counts: partition monitors across instances instead of one leader running every check.
- **Encrypted secrets.** Encrypt monitor credentials (headers, basic auth, browser variables) and channel secrets at rest with `VIGIL_SECRET`-derived keys.

## 2. Paging and response

- **Interactive chat:** acknowledge, resolve and escalate from Slack and Microsoft Teams messages; open an incident channel from an alert.
- **Mobile apps** with push notifications that can override Do Not Disturb, plus ack and resolve from the lock screen.
- **Contact-method verification** with one-time codes before a number or address can receive pages.
- **Routing rules:** route events from one integration key to different services or severities based on labels, like GoAlert's universal integration keys and PagerDuty's event orchestration.
- **Alert grouping:** fold related alerts (same service, same labels, or within a time window) into one page.
- **Schedule hygiene:**
  - Warn about gaps with nobody on call.
  - Notify people at shift start and end.
  - Report fairness and load across the rotation.
- **Quiet hours** for low-severity alerts: hold `warning` and `info` pages until working hours.

## 3. Synthetic monitoring

- **Bring your own Playwright tests.** Upload or point at a repo of `@playwright/test` specs and run them on a schedule and from runners.
- **Recorder.** A browser extension that records a journey into Opsvorn's step format.
- **CI/CD gating.** `vigil test run` or a GitHub Action that runs selected synthetics against a preview URL and fails the build on regressions.
- **Richer browser evidence:**
  - A Playwright trace and video for failed runs.
  - A network waterfall (HAR).
  - Console errors.
  - INP added to the LCP and CLS vitals already collected.
  - Visual diffs against a baseline screenshot.
- **More check types** to match Uptime Kuma's long tail: gRPC health, Postgres, MySQL, Redis and MongoDB, MQTT, SMTP and IMAP, WebSocket, SNMP, Docker containers and Kubernetes probes.
- **Network conditions:** throttled 3G or 4G profiles and device emulation for browser checks.

## 4. Observability (closing the Datadog gap)

- **OpenTelemetry ingest.** Accept OTLP metrics, logs and traces and store them in a columnar store (ClickHouse) with tiered retention.
- **Metric, log and trace monitors.** Threshold, change and anomaly monitors over ingested data, using the same alert, escalation and SLO machinery as synthetics.
- **Synthetics-to-trace correlation.** HTTP and API checks already send a W3C `traceparent`. With trace ingest, a failed check would link straight to its backend trace.
- **Dashboards and notebooks** for ad-hoc analysis, with uptime, SLO and synthetic widgets.
- **Real user monitoring:** a small browser SDK for web vitals, errors and sessions, compared with the synthetic results.
- **Service catalog:** owners, runbooks, dependencies, on-call and SLOs in one place, with the dependency graph driving alert suppression.

## 5. Incidents and communication

- **Incident command:** roles (commander, communications), a task checklist, and a timeline built automatically from alerts, acknowledgements and status-page updates.
- **Postmortems** generated from the timeline, with templates and follow-up action items.
- **Status page subscriptions:** email, SMS, webhook and RSS updates for subscribers. Also private (login-only) pages, custom domains and component groups.
- **Change events:** an API for deploys and feature-flag changes, shown on monitor charts and alert pages ("deployed 4 minutes before the outage").

## 6. Intelligence

- **AI summaries** of alerts and incidents: what failed, where, since when and what changed.
- **Likely-cause hints** from correlated signals: recent deploys, other failing monitors in the same region, dependency status.
- **Noise reports:** flapping monitors, alerts acknowledged and never acted on, and pages outside working hours per person.

## 7. Platform

- **Teams and multi-tenancy:** scope services, monitors, schedules and channels to teams, with team-level roles.
- **Single sign-on:** OIDC and SAML, SCIM provisioning, and TOTP or WebAuthn two-factor sign-in.
- **Infrastructure as code:** a Terraform provider and GitOps sync built on the existing import and export API.
- **SSRF guardrails:** optionally stop non-admin monitors from targeting private and link-local addresses (cloud metadata endpoints in particular).
- **Data portability:** importers for Uptime Kuma backups and GoAlert schedules and policies, and export of results and alert history.

## Limitations at the time of planning

- The runner job queue lives in the leader's memory: runner traffic must reach the leader, and queued jobs are lost on restart. See section 1.
- When a runner goes offline its location quietly drops out of quorum, and nobody is alerted.
- A new heartbeat monitor stays `pending` until its first ping.
- Email is the default contact method and fails until SMTP is configured under Settings.
- Monitors can target any address the server or runner can reach, including private networks. Restrict who can edit monitors accordingly.
- Native mobile apps were proposed separately from the installed web app. For the current authentication and paging capabilities, see [Platform](platform.md) and [Paging](paging.md).
