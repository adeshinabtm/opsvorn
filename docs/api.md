# API

Everything the app does goes through a JSON API under `/api/v1`, so a script can do whatever you can do with the mouse.

- [Get a key](#get-a-key)
- [Make a request](#make-a-request)
- [Find an endpoint](#find-an-endpoint)
- [Send alerts from other tools](#send-alerts-from-other-tools)
- [Other ways to automate](#other-ways-to-automate)

## Get a key

Open **Profile → API keys → Create API key** and copy the value, which starts with `vgl_`. It is shown once.

A key never does more than the person who created it. It works with the lower of its own role and that person's current role, so it loses rights when they do. For a key that belongs to a system instead of a person, use a [service account](platform.md#api-keys-and-service-accounts).

## Make a request

```bash
export OPSVORN_URL=https://opsvorn.example.com
export OPSVORN_API_KEY=vgl_…

# List monitors
curl -s "$OPSVORN_URL/api/v1/monitors" -H "Authorization: Bearer $OPSVORN_API_KEY"

# Acknowledge an alert
curl -s -X POST "$OPSVORN_URL/api/v1/alerts/<id>/ack" -H "Authorization: Bearer $OPSVORN_API_KEY"
```

Send bodies as JSON with `Content-Type: application/json`. An error has a matching status code and says what is wrong: `{"error":"Monitor not found"}`.

## Find an endpoint

The full reference is generated from the server's own routes, so it always matches the version you run:

- **In the app:** **Config as code → Reference → REST API**.
- **As a file:** `GET /api/v1/openapi.json`, for client generators and API tools.

The areas you'll use most:

| Area | Endpoints |
|---|---|
| Monitors | `/monitors`, `/monitors/:id/{pause,resume,run,results,events,timeseries}`, `/monitors/{test,bulk,export,import}` |
| Alerts | `/alerts`, `/alerts/:id/{ack,resolve,escalate,note}`, `/alerts/bulk`, `/alerts/stats` |
| On-call | `/services`, `/escalation-policies`, `/schedules`, `/schedules/:id/{shifts,overrides}`, `/oncall` |
| People | `/users`, `/users/:id/{contact-methods,notification-rules}`, `/api-keys` |
| Communication | `/channels`, `/status-pages`, `/incidents`, `/maintenance`, `/slos` |
| Telemetry | `/logs/{search,aggregate,tail}`, `/apm/spans/{search,aggregate}`, `/apm/traces/:traceId`, `/metrics/catalog`, `/telemetry/query`, `/dashboards` |
| System | `/overview`, `/stream` (server-sent events), `/settings`, `/audit`, `/locations` |
| Without a key | `/public/status-pages/:slug`, `/badge/:monitorId/{status,uptime}.svg`, `/ical/:token`, `/hb/:token`, `/integrations/:key/*`, and `/healthz` at the root |

## Send alerts from other tools

Tools you already have can page through Opsvorn. Open **Services**, choose the service that owns the problem, then **Add integration**. The key you get works with every address below, and an alert sent to it pages through that service's escalation policy.

| Tool | Address |
|---|---|
| Any script or webhook | `/api/v1/integrations/<key>/events` |
| Prometheus Alertmanager | `/api/v1/integrations/<key>/alertmanager` |
| Grafana | `/api/v1/integrations/<key>/grafana` |
| Datadog | `/api/v1/integrations/<key>/datadog` |
| Sentry | `/api/v1/integrations/<key>/sentry` |
| New Relic | `/api/v1/integrations/<key>/newrelic` |
| Anything that speaks PagerDuty's Events API v2 | `/v2/enqueue`, with the key as `routing_key` |

### From a script

```bash
KEY=<key>

curl -X POST "$OPSVORN_URL/api/v1/integrations/$KEY/events" -H 'content-type: application/json' \
  -d '{"action":"trigger","summary":"Disk 95% full on db-1","severity":"warning","dedupKey":"disk-db-1"}'

# When it's fine again
curl -X POST "$OPSVORN_URL/api/v1/integrations/$KEY/events" -H 'content-type: application/json' \
  -d '{"action":"resolve","dedupKey":"disk-db-1"}'
```

`action` is `trigger`, `acknowledge` or `resolve`. Send the same `dedupKey` each time, so that repeats update one alert instead of opening more, and `resolve` finds it. Form fields and plain text work too, for tools that can't send JSON.

### From Prometheus Alertmanager

```yaml
receivers:
  - name: opsvorn
    webhook_configs:
      - url: https://opsvorn.example.com/api/v1/integrations/<key>/alertmanager
        send_resolved: true
```

Firing alerts open an alert and resolved ones close it.

### From Grafana

Add a contact point of type **Webhook** with the Grafana address above, then use it in a notification policy.

### From tools that page with PagerDuty events

Change the address and the key, and keep the rest:

```bash
curl -X POST "$OPSVORN_URL/v2/enqueue" -H 'content-type: application/json' -d '{
  "routing_key":"<key>", "event_action":"trigger", "dedup_key":"cpu-web-3",
  "payload":{"summary":"CPU above 90% on web-3","source":"web-3","severity":"critical"}}'
```

## Other ways to automate

- **[Configuration as code](config-as-code.md):** keep monitors, schedules, dashboards and the rest in Git as YAML, preview the changes and apply them from CI.
- **[Heartbeats](monitor-types.md#heartbeats-for-scheduled-jobs):** one `curl` at the end of a job tells you when it stops running.
- **[Workflows](workflows.md):** let Opsvorn call other systems when something happens.
- **[Telemetry intake](telemetry/ingest.md):** addresses and formats for sending logs, metrics and traces.
