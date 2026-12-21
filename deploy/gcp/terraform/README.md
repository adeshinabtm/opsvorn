# Google Cloud to Vigil (Terraform)

This module connects one Google Cloud project to Vigil. The full reference (how Vigil maps log
entries, events and alerts, limits, troubleshooting) is in [docs/ingest/gcp.md](../../../docs/ingest/gcp.md).

It creates:
- **Logs.** A log sink routes the project's logs to the `vigil-logs` topic. A push subscription delivers each entry to `POST <vigil>/gcp/logs`, signed with an OIDC token, and a dead-letter topic keeps what Vigil didn't accept.
- **Change events.** The `cloud-builds` and `clouddeploy-operations` topics, which Cloud Build and Cloud Deploy publish to, and push subscriptions to `POST <vigil>/gcp/events`. Builds and rollouts become change events in Vigil.
- **Alerts** (optional). A Cloud Monitoring webhook notification channel pointing at a Vigil *Google Cloud Monitoring* integration, for alerting policies to page through Vigil.
- **Metrics** (optional). A `vigil-reader` service account with Monitoring Viewer and Compute Viewer, for Vigil's metrics and instances poller.

Requirements: Terraform 1.5 or later and the `hashicorp/google` provider 6.0 or later. The module
passes `terraform validate` with Terraform 1.17 and provider 8.12. It hasn't yet been applied to a
real project by the Vigil team, so treat the first apply as a trial: the checks in section 5 tell
you whether data arrives. You need Owner on the project, or these roles:
- Logs Configuration Writer
- Pub/Sub Admin
- Service Account Admin
- Project IAM Admin
- Service Usage Admin
- Monitoring NotificationChannel Editor, only with `alerts_webhook_url`

Vigil must be reachable from Google over HTTPS with a publicly trusted certificate.

## 1. Apply

Create an ingest key in Vigil (*Data sources > Ingest keys*), then:

```sh
cd deploy/gcp/terraform
export TF_VAR_vigil_ingest_key=<ingest key>
terraform init
terraform apply -var project_id=my-project -var vigil_endpoint=https://vigil.example.com
```

| Variable | Default | Notes |
| --- | --- | --- |
| `project_id` | required | The project to collect from. Apply once per project (with a separate state or workspace). |
| `vigil_endpoint` | required | Vigil's public base URL, `https://...`. |
| `vigil_ingest_key` | required | Pub/Sub push can't send custom headers, so the key goes in the push URLs (`?api_key=`). It is stored in the Terraform state: keep the state somewhere private. |
| `name` | `vigil` | Prefix of every resource name. |
| `log_filter` | everything except Data Access audit logs | The sink's [logging query](https://cloud.google.com/logging/docs/view/logging-query-language). Use `""` for everything. |
| `push_oidc` | `true` | Signs pushes with an OIDC token of the `vigil-push` service account (section 2). |
| `dead_letter`, `max_delivery_attempts` | `true`, `20` | After 20 failed pushes, a message moves to `vigil-dead-letter` (kept 7 days) instead of being retried until it expires. |
| `event_topics` | `["cloud-builds", "clouddeploy-operations"]` | Topics whose messages become change events. `[]` to skip. |
| `create_event_topics` | `true` | Set `false` when the topics already exist (other tools may subscribe to them too). |
| `alerts_webhook_url` | `""` | URL of a Vigil Google Cloud Monitoring integration (section 4). |
| `create_reader` | `true` | Creates the `vigil-reader` service account (section 3). |
| `reader_impersonators` | `[]` | Principals allowed to impersonate the reader instead of using a key. |

Changing `log_filter` later updates the sink in place. Logs routed before the apply aren't sent.

## 2. Make Vigil check the push token

Without this step, Vigil accepts a push on the ingest key alone. With it, every push must carry a
token signed by Google, for the `vigil-push` service account and Vigil's audience:

```sh
terraform output -json vigil_server_env
# {"VIGIL_GCP_PUSH_AUDIENCE":"https://vigil.example.com/gcp","VIGIL_GCP_PUSH_SERVICE_ACCOUNT":"vigil-push@my-project.iam.gserviceaccount.com"}
```

Set both variables in the environment of the Vigil server and restart it. Each project you apply
the module to has its own `vigil-push` service account, and the audience is the same for all:
list every project's account, comma-separated, in `VIGIL_GCP_PUSH_SERVICE_ACCOUNT`.

## 3. Metrics and instances

Add the project in Vigil (*Data sources > Cloud > Google Cloud > Add project*) with the reader
service account. Choose one way for Vigil to sign in:
- **A key.** Create one and paste its JSON into Vigil: `gcloud iam service-accounts keys create vigil-reader.json --iam-account="$(terraform output -raw reader_service_account)"`. Delete the file afterwards. Organizations created since 2024 usually block key creation (`iam.disableServiceAccountKeyCreation`); then use impersonation.
- **Impersonation.** Use it when Vigil runs on Google Cloud (GKE, Cloud Run, Compute Engine) under a service account of its own. Apply with `-var 'reader_impersonators=["serviceAccount:vigil@vigil-project.iam.gserviceaccount.com"]'`. In Vigil, choose the metadata server, and fill in *Impersonate* with the reader's email.

Vigil's *Test connection* lists the metric types it found and estimates the cost of reading them.

## 4. Alerts

In Vigil, add a *Google Cloud Monitoring* integration to the service that should be paged and copy
its URL (`https://vigil.example.com/api/v1/integrations/<token>/gcp-monitoring`). Apply again with
it:

```sh
terraform apply -var project_id=my-project -var vigil_endpoint=https://vigil.example.com \
  -var alerts_webhook_url=https://vigil.example.com/api/v1/integrations/<token>/gcp-monitoring
```

Then add the channel to alerting policies, in the console (*Monitoring > Alerting >* a policy *>
Edit > Notifications*) or with gcloud:

```sh
gcloud monitoring policies update <policy id> \
  --add-notification-channels="$(terraform output -raw notification_channel)"
```

An incident that opens triggers a Vigil alert, and one that closes resolves it.

## 5. Check it works

- **Vigil's Google Cloud page** (*Data sources > Cloud > Google Cloud*) counts the pushes per endpoint within a minute of the apply. The Logs explorer has the entries under `source:gcp.*`.
- **Push delivery.** In the console, under *Pub/Sub > Subscriptions > vigil-logs-push > Metrics*, *Oldest unacked message age* should stay near zero.
- **A build.** Run one (`gcloud builds submit ...`): it appears in Vigil's change events.
- **Dead letters.** Pull them with `gcloud pubsub subscriptions pull "$(terraform output -raw dead_letter_subscription)" --limit 10`. They are messages Vigil refused (a bad key or token) or couldn't store for 20 deliveries. Messages Vigil can't read at all are acknowledged and counted as rejected on its Google Cloud page instead, because redelivering them can't help.

| Symptom | Cause |
| --- | --- |
| The subscription shows 401 errors | The ingest key in the URL is wrong or revoked. Apply with a new key. |
| 401 errors only after setting the server variables | The token audience or service account doesn't match `VIGIL_GCP_PUSH_AUDIENCE` / `VIGIL_GCP_PUSH_SERVICE_ACCOUNT`. Vigil's Google Cloud page shows the token checks that failed. |
| No messages in the topic | The sink's writer identity lacks Publisher on the topic (the module grants it), or `log_filter` matches nothing. Try the filter in the Logs Explorer. |
| `Error 409: Resource already exists` for `cloud-builds` | The topic exists: set `create_event_topics = false`. |

## Costs and limits

- **Cloud Logging** doesn't charge for routing. The routed logs still go to the `_Default` bucket
  as before, unless you exclude them there.
- **Pub/Sub** charges $40 per TiB of throughput after the first 10 GiB a month per billing account.
  Publishing (by the sink) and delivery (to Vigil) both count, with a 1 KB minimum per request. A
  log entry is typically 1 to 2 KB.
- **Push rate.** Pub/Sub pushes one message per request and slows down when Vigil answers slowly or
  with errors; the backlog waits in the subscription for up to 7 days. On a busy development
  laptop, Vigil with its embedded database took 300 to 650 pushed entries a second. If your
  project logs more, narrow `log_filter` (for example `severity>=WARNING`, or
  `resource.type="k8s_container"`), or run Vigil on PostgreSQL.
- **Metrics polling.** Cloud Monitoring bills read calls per time series returned ($0.50 per
  million after the first million a month per billing account) and allows 6,000 time series
  queries a minute per project. Vigil's Google Cloud page shows the series each poll returned.

## Remove

`terraform destroy` removes everything the module created, including the event topics when it
created them. Keys created with gcloud must be deleted separately
(`gcloud iam service-accounts keys list --iam-account=...`).
