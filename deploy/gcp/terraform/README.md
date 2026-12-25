# Google Cloud to Opsvorn (Terraform)

This module connects one Google Cloud project to Opsvorn. The guide at
https://opsvorn.com/docs/gcp covers the same setup without Terraform.

It creates:
- **Logs.** A log sink routes the project's logs to the `opsvorn-logs` topic. A push subscription delivers each entry to `POST <opsvorn>/gcp/logs`, signed with an OIDC token, and a dead-letter topic keeps what Opsvorn didn't accept.
- **Change events.** The `cloud-builds` and `clouddeploy-operations` topics, which Cloud Build and Cloud Deploy publish to, and push subscriptions to `POST <opsvorn>/gcp/events`. Builds and rollouts become change events in Opsvorn.
- **Alerts** (optional). A Cloud Monitoring webhook notification channel pointing at an Opsvorn *Google Cloud Monitoring* integration, for alerting policies to page through Opsvorn.
- **Metrics** (optional). An `opsvorn-reader` service account with Monitoring Viewer and Compute Viewer, for Opsvorn's metrics and instances poller.

Requirements: Terraform 1.5 or later and the `hashicorp/google` provider 6.0 or later. The module
passes `terraform validate` with Terraform 1.17 and provider 8.12. It hasn't yet been applied to a
real project by the Opsvorn team, so treat the first apply as a trial: the checks in section 5 tell
you whether data arrives. You need Owner on the project, or these roles:
- Logs Configuration Writer
- Pub/Sub Admin
- Service Account Admin
- Project IAM Admin
- Service Usage Admin
- Monitoring NotificationChannel Editor, only with `alerts_webhook_url`

Opsvorn must be reachable from Google over HTTPS with a publicly trusted certificate.

## 1. Apply

Create an ingest key in Opsvorn (*Data sources > Ingest keys*), then:

```sh
mkdir opsvorn-gcp && cd opsvorn-gcp
terraform init -from-module='https://opsvorn.example.com/install/gcp-terraform.tgz'
export TF_VAR_opsvorn_ingest_key=<ingest key>
terraform apply -var project_id=my-project -var opsvorn_endpoint=https://opsvorn.example.com
```

`opsvorn.example.com` stands for your workspace's address. The module needs Terraform 1.5 or later.

| Variable | Default | Notes |
| --- | --- | --- |
| `project_id` | required | The project to collect from. Apply once per project (with a separate state or workspace). |
| `opsvorn_endpoint` | required | Opsvorn's public base URL, `https://...`. |
| `opsvorn_ingest_key` | required | Pub/Sub push can't send custom headers, so the key goes in the push URLs (`?api_key=`). It is stored in the Terraform state: keep the state somewhere private. |
| `name` | `opsvorn` | Prefix of every resource name. |
| `log_filter` | everything except Data Access audit logs | The sink's [logging query](https://cloud.google.com/logging/docs/view/logging-query-language). Use `""` for everything. |
| `push_oidc` | `true` | Signs pushes with an OIDC token of the `opsvorn-push` service account (section 2). |
| `dead_letter`, `max_delivery_attempts` | `true`, `20` | After 20 failed pushes, a message moves to `opsvorn-dead-letter` (kept 7 days) instead of being retried until it expires. |
| `event_topics` | `["cloud-builds", "clouddeploy-operations"]` | Topics whose messages become change events. `[]` to skip. |
| `create_event_topics` | `true` | Set `false` when the topics already exist (other tools may subscribe to them too). |
| `alerts_webhook_url` | `""` | URL of an Opsvorn Google Cloud Monitoring integration (section 4). |
| `create_reader` | `true` | Creates the `opsvorn-reader` service account (section 3). |
| `reader_impersonators` | `[]` | Principals allowed to impersonate the reader instead of using a key. |

Changing `log_filter` later updates the sink in place. Logs routed before the apply aren't sent.

## 2. Require signed pushes

Without this step, Opsvorn accepts a push on the ingest key alone. With it, every push must also
carry a token signed by Google for the `opsvorn-push` service account and your workspace's address.

In Opsvorn, open *Data sources > Cloud > Google Cloud > Setup*, enter the project ID and press
*Require signed pushes* once data is arriving. Each project you apply the module to has its own
account (`terraform output -raw push_service_account`): add every project, because pushes from
accounts that are not on the list are refused from then on.

## 3. Metrics and instances

Create a key for the reader service account and paste its JSON into Opsvorn (*Data sources > Cloud >
Google Cloud > Add project*). Delete the file afterwards:

```sh
gcloud iam service-accounts keys create opsvorn-reader.json \
  --iam-account="$(terraform output -raw reader_service_account)"
```

- **Several projects.** One key can read them all: apply with `-var 'reader_impersonators=["serviceAccount:<the account that has the key>"]'` in the other projects, and enter each project's own reader under *Impersonate* in Opsvorn.
- **Keys are blocked.** Organizations created since 2024 usually forbid service account keys (`iam.disableServiceAccountKeyCreation`). Ask an organization policy administrator for an exception for this project. Logs, events and alerts work without a key.

Opsvorn's *Test connection* lists the metric types it found and estimates the cost of reading them.

## 4. Alerts

In Opsvorn, add a *Google Cloud Monitoring* integration to the service that should be paged and copy
its URL (`https://opsvorn.example.com/api/v1/integrations/<token>/gcp-monitoring`). Apply again with
it:

```sh
terraform apply -var project_id=my-project -var opsvorn_endpoint=https://opsvorn.example.com \
  -var alerts_webhook_url=https://opsvorn.example.com/api/v1/integrations/<token>/gcp-monitoring
```

Then add the channel to alerting policies, in the console (*Monitoring > Alerting >* a policy *>
Edit > Notifications*) or with gcloud:

```sh
gcloud monitoring policies update <policy id> \
  --add-notification-channels="$(terraform output -raw notification_channel)"
```

An incident that opens triggers an Opsvorn alert, and one that closes resolves it.

## 5. Check it works

- **Opsvorn's Google Cloud page** (*Data sources > Cloud > Google Cloud*) counts the pushes per endpoint within a minute of the apply. The Logs explorer has the entries under `source:gcp.*`.
- **Push delivery.** In the console, under *Pub/Sub > Subscriptions > opsvorn-logs-push > Metrics*, *Oldest unacked message age* should stay near zero.
- **A build.** Run one (`gcloud builds submit ...`): it appears in Opsvorn's change events.
- **Dead letters.** Pull them with `gcloud pubsub subscriptions pull "$(terraform output -raw dead_letter_subscription)" --limit 10`. They are messages Opsvorn refused (a bad key or token) or couldn't store for 20 deliveries. Messages Opsvorn can't read at all are acknowledged and counted as rejected on its Google Cloud page instead, because redelivering them can't help.

| Symptom | Cause |
| --- | --- |
| The subscription shows 401 errors | The ingest key in the URL is wrong or revoked. Apply with a new key. |
| 401 errors only after requiring signed pushes | The project's `opsvorn-push` account isn't on the list. Opsvorn's Google Cloud page shows the token checks that failed. |
| No messages in the topic | The sink's writer identity lacks Publisher on the topic (the module grants it), or `log_filter` matches nothing. Try the filter in the Logs Explorer. |
| `Error 409: Resource already exists` for `cloud-builds` | The topic exists: set `create_event_topics = false`. |

## Costs and limits

- **Cloud Logging** doesn't charge for routing. The routed logs still go to the `_Default` bucket
  as before, unless you exclude them there.
- **Pub/Sub** charges $40 per TiB of throughput after the first 10 GiB a month per billing account.
  Publishing (by the sink) and delivery (to Opsvorn) both count, with a 1 KB minimum per request. A
  log entry is typically 1 to 2 KB.
- **Push rate.** Pub/Sub pushes one message per request and slows down when Opsvorn answers slowly or
  with errors; the backlog waits in the subscription for up to 7 days. On a busy development
  laptop, Opsvorn with its embedded database took 300 to 650 pushed entries a second. If your
  project logs more, narrow `log_filter` (for example `severity>=WARNING`, or
  `resource.type="k8s_container"`), or run Opsvorn on PostgreSQL.
- **Metrics polling.** Cloud Monitoring bills read calls per time series returned ($0.50 per
  million after the first million a month per billing account) and allows 6,000 time series
  queries a minute per project. Opsvorn's Google Cloud page shows the series each poll returned.

## Remove

`terraform destroy` removes everything the module created, including the event topics when it
created them. Keys created with gcloud must be deleted separately
(`gcloud iam service-accounts keys list --iam-account=...`).
