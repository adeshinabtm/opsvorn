# First steps

This takes you from an empty workspace to a check that pages you and a server that reports its metrics and logs. It needs a running Opsvorn; [Self-hosting](self-hosting.md) covers the installation. To look around first, use the [demo](https://opsvorn.com/demo).

- [Get paged when a website fails](#get-paged-when-a-website-fails)
- [Collect telemetry from a server](#collect-telemetry-from-a-server)
- [Alert on what you collect](#alert-on-what-you-collect)
- [How the parts fit together](#how-the-parts-fit-together)
- [Where to go next](#where-to-go-next)

## Get paged when a website fails

1. **How you are reached.** Click your name at the top right, open **Notifications** and add a contact method. **Push to this device** works at once. Email needs an SMTP server and texts and calls need a Twilio account, both under **Settings**. Send yourself a test.
2. **Who is on call.** Open **On-call schedules → New schedule** and add a weekly rotation with yourself in it.
3. **Who is next.** Open **Escalation policies → New policy**. Step 1 pages the schedule. Step 2 pages a second person after five minutes.
4. **What is paged.** Open **Services → New service**, name it after the thing it stands for, such as Website, and choose the policy.
5. **What is checked.** Open **Monitors → New monitor**, choose **HTTP(S)**, enter an address, and choose the service under **Alerting**. **Test now** runs the check once without saving it.

To see the whole path work, point the monitor at an address that fails, such as `https://example.com/missing` with 200 as the expected status. After the failures you allowed, an alert opens and you are paged. Acknowledge it from the message and the escalation stops. Correct the address, and the alert resolves by itself.

## Collect telemetry from a server

Open **Opsvorn Agent**, create an ingest key and run the command it shows on a Linux server:

```bash
curl -fsSL https://opsvorn.example.com/install/agent.sh | sudo env \
  OPSVORN_URL=https://opsvorn.example.com \
  OPSVORN_INGEST_KEY=vgi_... \
  OPSVORN_ENV=production \
  OPSVORN_LOG_FILES='nginx=/var/log/nginx/*.log' \
  sh
```

Within a minute the server is in **Infrastructure** with its CPU, memory, disks and network, and its log lines are in **Logs**. The agent also receives OpenTelemetry on `http://127.0.0.1:4318` and StatsD on UDP port 8125, so apps on that server can send traces and their own metrics without a key.

The same page has the steps for Windows, macOS and Kubernetes. **Data sources** connects AWS, Azure and Google Cloud, and takes data from OpenTelemetry, Prometheus, Fluent Bit and [many other senders](telemetry/ingest.md).

## Alert on what you collect

1. Open **Logs** and search for `status:error`.
2. Choose **Create monitor** above the results. The search is filled in.
3. Group by `service`, set the threshold, such as more than 20 in five minutes, and choose the service to page.

The monitor watches every service by itself and opens one alert for each that crosses the line. Metrics, events, traces, errors and SLOs work the same way; see [Query monitors](telemetry/monitors.md).

## How the parts fit together

```
Monitor ──(fails)──▶ Alert on a service ──▶ Escalation policy
   │                                           │ step 1: on-call schedule ─▶ person ─▶ their notification rules
   │                                           │ step 2, after 5 minutes: second person
   │                                           └ step 3: a chat channel   (and again, if you want)
   ├─▶ Channels (a message, no escalation)
   ├─▶ Status page components
   └─▶ SLOs
```

| Term | Meaning |
|---|---|
| **Monitor** | A question asked again and again: does this address answer, is this number too high. It is pending, up, degraded, down, paused or in maintenance. |
| **Location** | Where checks run. `local` is the server itself, and every other one is a [private location](runners.md). |
| **Service** | What gets paged. Monitors, SLOs and other tools open alerts on it, and its escalation policy decides who hears about them. |
| **Alert** | Something needs attention: triggered, acknowledged, resolved. The same problem never opens a second alert while the first is open. |
| **Escalation policy** | Steps that reach people, schedules and channels, each with the time to wait before the next. |
| **Schedule** | Rotations in layers. The top layer wins, and overrides win over all of them. |
| **Notification rules** | Each person's own order: push first, a call after two minutes. Without rules, every contact method is used at once. |
| **Channel** | A team destination such as Slack, Teams or a webhook. |
| **Incident** | What you declare when customers notice. It has a lead, a timeline and updates for the status page. |
| **Ingest key** | A key that can only send telemetry (`vgi_…`). |

## Where to go next

- Invite your team and set up single sign-on: [Platform](platform.md)
- Move an on-call setup, monitors or dashboards from another tool: **Migrate to Opsvorn** in the app, and [Moving from another tool](migrating.md)
- Send alerts from Alertmanager, Grafana and other tools: [API and webhooks](api.md#send-alerts-from-other-tools)
- Test a sign-in or a checkout from the outside: [Synthetic testing](synthetics.md)
- Tell customers what is going on: [Status pages](status-pages.md)
- Keep everything in Git: [Configuration as code](config-as-code.md)
- Know whether you are reliable enough: [SLOs](slos.md)
