# Example Opsvorn configuration repository

A complete, working configuration for a "checkout" team, written as Opsvorn resources
(`apiVersion: opsvorn.com/v1`). Copy this folder into a Git repository and point Opsvorn at it.

| File | Resources |
|---|---|
| `people.yaml` | Two responders (`User`) |
| `oncall.yaml` | A weekly `Schedule` and the `payments-escalation` `EscalationPolicy` |
| `channels.yaml` | A Slack `NotificationChannel` whose webhook URL is a `secretRef` |
| `services.yaml` | The `checkout-api` `Service`, paged through the escalation policy |
| `monitors/checkout-api.yaml` | HTTP uptime, APM latency, log errors, a composite and a heartbeat `Monitor` |
| `slos.yaml` | A 99.9 % availability `SLO` with burn-rate paging |
| `maintenance.yaml` | A weekly `MaintenanceWindow` |
| `status-page.yaml` | A public `StatusPage` |
| `dashboards/checkout-api.yaml` | A `Dashboard` with note, monitor, SLO, latency and log widgets |
| `log-pipelines.yaml` | A `LogPipeline` that tags checkout logs |

## Before you apply

1. Store the Slack webhook as an Opsvorn secret (it never goes into Git):

   ```sh
   opsvornctl secrets set slack webhookUrl=https://hooks.slack.com/services/T000/B000/XXXX
   ```

2. The uptime check reads its URL from the `CHECKOUT_API_URL` variable, so one repository can
   serve staging and production. Set it on the Git source in Opsvorn (Config as code → Sources →
   Variables), or pass it to the CLI:

   ```sh
   opsvornctl plan  -f . --var CHECKOUT_API_URL=https://checkout.example.com/healthz
   opsvornctl apply -f . --var CHECKOUT_API_URL=https://checkout.example.com/healthz
   ```

   In CI, `OPSVORN_VAR_CHECKOUT_API_URL` works too.

3. Validate offline at any time (no server needed):

   ```sh
   opsvornctl validate -f .
   ```

See [docs/config-as-code.md](../../docs/config-as-code.md) for every kind, the CLI, Git sync and
the GitHub Action in [examples/github-action](../github-action).
