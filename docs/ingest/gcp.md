# Google Cloud

Opsvorn gets Google Cloud data in three ways. Google pushes logs and notifications to Opsvorn, Cloud Monitoring calls Opsvorn's alert webhook, and Opsvorn polls Google's APIs for metrics and VMs. No agent or forwarder runs in your project.

| Signal | How it reaches Opsvorn | What it becomes |
| --- | --- | --- |
| Logs | Cloud Logging Log Router sink → Pub/Sub topic → push subscription → `POST /gcp/logs` | Logs. Service, env, version and host come from the monitored resource and its labels. |
| Change events | Admin Activity and System Event audit logs, on the same sink. Cloud Build and Cloud Deploy notifications → `POST /gcp/events`. | Change events (deployments, config and infrastructure changes) on the service's timeline. |
| Alerts | A Cloud Monitoring webhook notification channel → `POST /api/v1/integrations/<token>/gcp-monitoring` | Opsvorn alerts that page the service's on-call |
| Metrics | Opsvorn polls the Cloud Monitoring API (`projects.timeSeries.list`) | Metrics named `gcp.<service>.<path>`, the names Datadog uses |
| VMs | Opsvorn lists Compute Engine instances (`instances.aggregatedList`) | Hosts in Infrastructure, running or stopped |

```mermaid
flowchart LR
  subgraph project["Your Google Cloud project"]
    logging["Cloud Logging"] -->|"Log Router sink"| logs[("topic opsvorn-logs")]
    build["Cloud Build"] --> builds[("topic cloud-builds")]
    deploy["Cloud Deploy"] --> deploys[("topic clouddeploy-operations")]
    policies["Alerting policies"]
    apis["Monitoring and Compute Engine APIs"]
  end
  logs -->|"push"| L["Opsvorn: POST /gcp/logs"]
  builds -->|"push"| E["Opsvorn: POST /gcp/events"]
  deploys -->|"push"| E
  policies -->|"webhook channel"| A["Opsvorn: /api/v1/integrations/&lt;token&gt;/gcp-monitoring"]
  P["Opsvorn poller"] -->|"every 2 minutes"| apis
```

Contents: [Set up](#set-up) · [Reference](#reference) · [Limits](#limits) · [Troubleshooting](#troubleshooting) · [Measured throughput](#measured-throughput) · [What was tested](#what-was-tested) · [Try it locally](#try-it-locally)

## Set up

### With the wizard (recommended)

Open **Data sources → Cloud → Google Cloud → Set up**. The wizard fills your values into every command:

1. **Choose what to send:** Logs, Change events, Alerts, Metrics and VMs. Also choose the project and how to run the commands, gcloud or Terraform.
2. **Create an ingest key,** or paste one you have (only admins can create keys). Pub/Sub sends it in the push URL.
3. **Choose the service to page.** The wizard creates its Cloud Monitoring integration. Only admins can create integrations and see their URLs; other users are asked to get the URL from an admin.
4. **Choose how Opsvorn signs in for metrics:**
   - **Service account key:** a key of a read-only `opsvorn-reader` service account, stored encrypted.
   - **Opsvorn runs on Google Cloud** (self-managed installations only)**:** Opsvorn's own service account impersonates `opsvorn-reader`, so there is no key to store or rotate.
5. **Run the commands** in Cloud Shell as a project owner, or **apply the Terraform module**. The commands are in [What the commands create](#what-the-commands-create).
6. **Make Opsvorn check the push tokens:** set two variables on the Opsvorn server ([Signed pushes](#signed-pushes-oidc)).
7. **Add the project to Opsvorn** for metrics and VMs. The step shows the connection test, the services found and a monthly cost estimate.
8. **Check that data arrives.** Each signal turns green when its first data arrives. Logs, change events and metrics also show their last error, and push tokens how many pushes were refused.

Afterwards, **Data sources → Cloud → Google Cloud** has three tabs:

- **Overview:** traffic, change events, alerts, metrics and VMs. The counters cover the time since the Opsvorn server started.
- **Projects:** add, test, poll now, pause, edit and remove polled projects. Responders can poll now; the other actions are for admins.
- **Set up:** the wizard again.

### With Terraform

The module in [`deploy/gcp/terraform`](../../deploy/gcp/terraform/README.md) creates the same resources as the gcloud commands. Its README covers:

- [Applying it](../../deploy/gcp/terraform/README.md#1-apply)
- [Signed pushes](../../deploy/gcp/terraform/README.md#2-require-signed-pushes)
- [Metrics and instances](../../deploy/gcp/terraform/README.md#3-metrics-and-instances)
- [Alerts](../../deploy/gcp/terraform/README.md#4-alerts)
- [Checking it works](../../deploy/gcp/terraform/README.md#5-check-it-works)
- [Costs](../../deploy/gcp/terraform/README.md#costs-and-limits)
- [Removing it](../../deploy/gcp/terraform/README.md#remove)

The ingest key is a sensitive variable, but it ends up in the Terraform state because it is part of the push URLs. The module always routes logs. To set up only some of the other signals, use the gcloud commands.

### What the commands create

| Block | Resources |
| --- | --- |
| Variables | Enables `pubsub`, `logging`, `monitoring` and (for impersonation) `iamcredentials` APIs. Looks up Google's Pub/Sub service agent. |
| Signed pushes | Service account `opsvorn-push`. Pub/Sub's service agent gets `roles/iam.serviceAccountTokenCreator` on it, so it can sign push tokens. |
| Dead letters | Topic and subscription `opsvorn-dead-letter`. Messages Opsvorn refused 20 times wait there for 7 days. |
| Logs | Topic `opsvorn-logs`. Sink `opsvorn-logs` routes every log except Data Access audit logs (`NOT log_id("cloudaudit.googleapis.com/data_access")`), and its writer identity gets `roles/pubsub.publisher`. Push subscription `opsvorn-logs-push` targets `$OPSVORN/gcp/logs?api_key=…`. |
| Change events | Topics `cloud-builds` and `clouddeploy-operations` (created if missing). Push subscriptions `opsvorn-cloud-builds-push` and `opsvorn-clouddeploy-operations-push` target `/gcp/events`. |
| Alerts | Notification channel `Opsvorn` of type `webhook_tokenauth` with the integration URL. Add it to each alerting policy that should page. |
| Metrics reader | Service account `opsvorn-reader` with `roles/monitoring.viewer` and `roles/compute.viewer`, plus a key or an impersonation grant (`roles/iam.serviceAccountTokenCreator` for Opsvorn's account). |

All push subscriptions use these settings:

- 60 s ack deadline.
- Retention 7 days.
- Retry delays from 10 s to 600 s.
- When enabled, the signed-push audience and service account, and the dead-letter topic after 20 delivery attempts.

New organizations usually forbid service account keys (`iam.disableServiceAccountKeyCreation`). When Opsvorn runs on Google Cloud, use impersonation instead.

### Signed pushes (OIDC)

The URL carries the ingest key. A signed push also proves the request came from your Pub/Sub subscription. Turn it on in **Data sources → Cloud → Google Cloud → Setup**: enter the project ID and press **Require signed pushes** (`PUT /api/v1/gcp/push-tokens`). From then on, every push needs a token of a listed account, so add each project you collect from. The change applies within 10 seconds.

Self-managed installations can set it in the server's environment instead, which takes precedence over the setting:

```sh
OPSVORN_GCP_PUSH_AUDIENCE=https://opsvorn.example.com/gcp
OPSVORN_GCP_PUSH_SERVICE_ACCOUNT=opsvorn-push@my-project.iam.gserviceaccount.com
```

Setting either variable makes the token required. With several projects, list every project's push account, separated by commas or spaces.

Opsvorn checks every push token:

- The algorithm is RS256, signed by one of Google's current keys. Keys come from `https://www.googleapis.com/oauth2/v3/certs` and are cached for their `max-age` (one hour by default). An unknown key id triggers a refetch, at most once a minute.
- The issuer is `accounts.google.com` or `https://accounts.google.com`.
- `exp` and `iat` are valid, with 300 s of clock skew.
- `aud` contains the audience.
- `email` is one of the listed accounts, and `email_verified` is true.

Opsvorn needs outbound HTTPS to `www.googleapis.com`. When Google's keys can't be fetched and none are cached, pushes get 503 and Pub/Sub redelivers them.

The Overview and the wizard show the configured audience and accounts, with the number of tokens verified and refused since the server started.

### Alerts

The wizard creates an Opsvorn integration of type `gcp-monitoring` on the service to page. Its URL is the webhook of the `Opsvorn` notification channel.

In the console, add the channel to a policy under **Monitoring → Alerting → a policy → Edit → Notifications**. Or use gcloud:

```sh
gcloud monitoring policies update POLICY_ID --add-notification-channels="$CHANNEL"
```

The channel's test notification is acknowledged and doesn't open an alert. Error Reporting notifications sent to the same channel also open alerts, one per error group.

### Metrics and VMs

**Projects → Add project** asks for:

- A name.
- The project id. When empty, Opsvorn uses the project of the key.
- How to sign in: a service account key (JSON), or Opsvorn's own credentials from the metadata server. Either can impersonate another account.
- The services to read.
- Other metric prefixes, for custom and agent metrics.
- The poll interval.
- Whether to list Compute Engine VMs.
- Tags added to everything the project sends.

**Test** signs in, lists the metric descriptors of each service and the instances, then shows:

- What it found, for example "312 metric types in 5 services (Compute Engine 120, …) and 14 Compute Engine instances".
- A warning for each service it could not read, saying why: API disabled, role missing, project not found.
- Sign-in failures with their fix: the key was deleted or disabled, the account no longer exists or is disabled, the server's clock is off, or impersonation isn't allowed.
- The monthly estimate of series read, calls and cost.

The same accounts can be managed through the API (admin role) at `/api/v1/cloud/accounts`:

```sh
curl -X POST "$OPSVORN/api/v1/cloud/accounts" -H "authorization: Bearer $OPSVORN_API_KEY" -H 'content-type: application/json' -d '{
  "provider": "gcp",
  "name": "production",
  "config": { "projectId": "my-project", "auth": "service_account_key", "intervalSeconds": 120, "collectInstances": true,
              "metricPrefixes": ["compute.googleapis.com", "run.googleapis.com", "cloudsql.googleapis.com"] },
  "secrets": { "serviceAccountKey": "{ …contents of opsvorn-reader.json… }" },
  "tags": { "env": "production" }
}'
```

`POST /api/v1/cloud/accounts/test` takes the same body and runs the connection test without saving. `POST /api/v1/cloud/accounts/<id>/poll` polls now.

| Config field | Values |
| --- | --- |
| `projectId` | Optional. Defaults to the key's `project_id`. |
| `auth` | `service_account_key` (needs the `serviceAccountKey` secret), or `metadata` (Opsvorn's own credentials on Google Cloud). |
| `impersonate` | Optional. A service account to act as, through the IAM Credentials API. |
| `metricPrefixes` | 1 to 50 metric type prefixes, for example `compute.googleapis.com` or `custom.googleapis.com/checkout`. |
| `intervalSeconds` | 60 to 3600. The default is 120. |
| `collectInstances` | List Compute Engine VMs as hosts. The default is true. |

## Reference

### Endpoints

| Endpoint | Sent by | Body |
| --- | --- | --- |
| `POST /gcp/logs` | The push subscription of the sink's topic | Pub/Sub push requests carrying LogEntries |
| `POST /gcp/events` | Push subscriptions of `cloud-builds` and `clouddeploy-operations`, or a Cloud Monitoring Pub/Sub notification channel | Pub/Sub push requests |
| `POST /api/v1/integrations/<token>/gcp-monitoring` | A Cloud Monitoring webhook channel | An incident (schema 1.1 or 1.2), or an Error Reporting notification |

The push endpoints are at the server root, not under `/api/v1`.

**Ingest key:**

- Opsvorn reads it from the `X-Opsvorn-Key` or `DD-API-KEY` header, else from `Authorization`, else from `?api_key=`. Pub/Sub can't set headers, so the push URL carries the key.
- A JWT in `Authorization` is Pub/Sub's push token, never the key.
- The alert webhook is authenticated by the integration token in its path.

**Accepted bodies:**

- **Pub/Sub's JSON wrapper:** `{"message": {"data", "attributes", "messageId", "publishTime"}, "subscription"}`, including the snake_case variants, and arrays of wrappers.
- **Unwrapped deliveries:** the raw message data. Metadata is in the `x-goog-pubsub-*` headers, and with write-metadata on, attributes arrive as plain headers.
- **Content in the message:** LogEntries, `entries.write` bodies (`{"entries": [...]}`), NDJSON, plain text and plain JSON.
- Bodies can be gzip-compressed.

### Responses and redelivery

Pub/Sub redelivers anything but a 2xx for up to 7 days, and slows the whole subscription down while it does. So Opsvorn acknowledges a push whenever a retry can't help:

| Situation | Response | Pub/Sub then |
| --- | --- | --- |
| Stored (all or some records) | `204`, with `x-opsvorn-records-accepted` and `x-opsvorn-records-rejected` | Acknowledges the message |
| The message can never be stored: invalid JSON, data that isn't base64, too large, unprocessable | `204`, the reason in `x-opsvorn-error`, counted as rejected | Acknowledges and drops it |
| Missing or wrong ingest key; missing or invalid push token when tokens are required | `401` | Redelivers, then dead-letters after 20 attempts |
| Opsvorn is overloaded | `429`, `retry-after: 30` | Redelivers with the subscription's backoff |
| Storage is down, or Google's signing keys can't be fetched | `503`, `retry-after: 30` | Redelivers |

### LogEntry → Opsvorn log

| LogEntry | Opsvorn log |
| --- | --- |
| `timestamp` | Timestamp. Falls back to `receiveTimestamp`, then the Pub/Sub `publishTime`, then the time received. |
| `severity` (name or number) | Status. DEBUG → debug; INFO and NOTICE → info; WARNING → warn; ERROR → error; CRITICAL, ALERT and EMERGENCY → critical. For DEFAULT or a missing severity, Opsvorn uses the first of these: a level in jsonPayload (`severity`, `level`, `levelname`, `log.level` or `lvl`); the HTTP status (5xx → error, 4xx → warn); info. A failed audit call is an error. |
| `textPayload`, or jsonPayload `message`, `msg`, `log`, `textPayload` or `MESSAGE` | Message, up to 32,000 characters. Without one: the request line (`GET /cart 503 250ms`) for request logs, the audit summary for audit logs, or the jsonPayload as JSON (2,000 characters). |
| `resource` | Service, host, version, env and tags; see [Resource types](#resource-types). `source` is `gcp.<resource type>`. |
| `labels` | Up to 32 tags. GKE's `k8s-pod/<label>` becomes `<label>`. Pod-template bookkeeping labels and `compute.googleapis.com/*` are dropped. Labels `env` or `environment` set the env when the resource gives none. |
| `logName` | Tag `log`, the decoded log id (`run.googleapis.com/requests`, `stdout`…), and `project_id`. |
| `trace`, `spanId` | Trace id (from `projects/<p>/traces/<id>`) and span id. Span ids are read as hex at 16 characters; other all-digit ids (the decimal ids of `X-Cloud-Trace-Context`) are converted. The log opens on its trace in APM. |
| `httpRequest` | `http.method`, `http.url`, `http.status_code`, `http.useragent`, `http.referer`, `http.version`, `network.client.ip`, `network.destination.ip`, `network.bytes_read`, `network.bytes_written`, `duration` (milliseconds) and the `http.cache_*` flags |
| jsonPayload `logging.googleapis.com/*` keys (trace, spanId, labels, insertId, sourceLocation, operation, trace_sampled) | Read as if Cloud Logging had lifted them into the entry |
| jsonPayload `stack_trace` or `stackTrace` | `error.stack` |
| jsonPayload `serviceContext` | Service and version, when the resource gives none |
| Other jsonPayload keys | Attributes. Keys that collide with attributes Opsvorn sets on the same entry (`gcp` always; `http`, `network`, `usr`, `evt`, `error` or `duration` when set) move under `payload`. |
| `protoPayload` | Attribute `protoPayload`. Audit logs also get `usr.email`, `network.client.ip`, `http.useragent`, `evt.name` (the method) and `evt.outcome`, and the message is `<method> <resource> by <principal>` with `failed (<code>: <message>)` on errors. App Engine request logs get `METHOD resource status`. |
| `insertId`, `operation`, `sourceLocation`, `receiveTimestamp`, `traceSampled`, `split`, `errorGroups`, `resource`, `labels`, `severity`, `logName`, `trace` | Kept under `gcp.*` |

GKE Kubernetes events (`kind: Event`) get `<reason>: <message>`, and `type: Warning` becomes warn.

### Resource types

Every log is tagged with `project_id`, `resource_type`, `zone` or `location`, and `region`.

| Resource type | Service | Host | Version | Other tags |
| --- | --- | --- | --- | --- |
| `gce_instance` | — | VM name (entry label `compute.googleapis.com/resource_name`, or the audit log's `resourceName`), else the instance id | — | `instance_id` |
| `k8s_container`, `k8s_pod` | Pod label `tags.datadoghq.com/service`, `app.kubernetes.io/name`, `app`, `k8s-app` or `service`, else the container name | The node's VM | Pod label `app.kubernetes.io/version` or `version` | `kube_cluster_name`, `kube_namespace`, `pod_name`, `kube_container_name`. Env comes from pod label `env`, `environment` or `tags.datadoghq.com/env`. |
| `k8s_node` | — | Node name | — | `kube_cluster_name` |
| `k8s_cluster` | — | — | — | `kube_cluster_name` |
| `cloud_run_revision` | Service name | — | Revision | `configuration_name`, `revision_name` |
| `cloud_run_job` | Job name | — | Execution | `job_name` |
| `cloud_function` | Function name | — | — | `function_name` |
| `gae_app` | Module | — | Version | — |
| `cloudsql_database` | — | Instance | — | `database_id` |
| `http_load_balancer`, `l7_lb_rule`, `internal_http_lb_rule` | Backend service, else the URL map | — | — | `url_map_name`, `forwarding_rule_name`, `target_proxy_name`, `backend_service_name` |
| `gcs_bucket` | Bucket | — | — | `bucket_name` |
| `bigquery_resource`, `bigquery_dataset`, `bigquery_project` | `bigquery` | — | — | `dataset_id` |
| `pubsub_topic`, `pubsub_subscription` | Topic or subscription id | — | — | `topic_id` or `subscription_id` |
| Any other type | — | — | — | Its resource labels, up to 20 tags |

### Audit logs → change events

Admin Activity (`cloudaudit.googleapis.com/activity`) and System Event (`cloudaudit.googleapis.com/system_event`) entries become change events. They are also kept as logs.

| Method | Change kind | Example |
| --- | --- | --- |
| Cloud Run `Services`/`Jobs` `Create`, `Replace` or `Update`; Cloud Functions `CreateFunction` or `UpdateFunction`; App Engine `Versions.CreateVersion`; Kubernetes `io.k8s.apps.v1.(deployments\|statefulsets\|daemonsets).(create\|update\|patch)` | `deployment`. The version is the image tag, or the first 12 characters of the digest. | `google.cloud.run.v1.Services.ReplaceService on services/checkout` |
| Methods about IAM policies, permissions, metadata, labels, tags, config, settings, secrets, firewalls, service accounts, roles, keys or policies, and `.patch`, `.update`, `.setX`, `UpdateX`, `SetX` (but not insert or create) | `config` | `SetIamPolicy`, `compute.firewalls.patch` |
| Every other write (insert, create, delete…) | `infrastructure` | `v1.compute.instances.insert` |
| System Event entries | `infrastructure` | `compute.instances.preempted` |

**Skipped:**

- Failed calls.
- Read-only methods: get, list, search, lookup, query, test, validate, check, batchGet and aggregated.
- Routine Kubernetes writes: leases, events, endpoints, endpointslices, the review types, CSRs, service account tokens and `.status` updates.
- Kubernetes calls made by `system:` principals.

**Alert type:**

- Deletes and removals are warnings.
- So are System Events about preemption, host errors, guest terminations, repairs, crashes, failures and terminations.
- Deployments are successes. Everything else is info.

**Change fields:**

- **Text:** resource, method (and the Google service), principal, caller IP, image, project and operation.
- **Author:** the principal.
- **Link:** a Logs Explorer link to the entry.
- **Service:** the resource's service, else the name in `…/(deployments|statefulsets|daemonsets|functions|services|jobs)/<name>`.
- **Tags:** the resource's tags plus `method` and `gcp_service`.

A long-running operation logs a first and a last entry, so the dedup key is the operation (`gcp:op:<producer>:<id>`), else the entry's `insertId`. Redeliveries and both halves of an operation make one change.

### Cloud Build, Cloud Deploy and Monitoring notifications (`/gcp/events`)

| Notification | What Opsvorn stores |
| --- | --- |
| Cloud Build (topic `cloud-builds`, the Build resource as data) | A log for every status. A finished build is also a `custom` change. |
| Cloud Deploy (topic `clouddeploy-operations`, attributes only) | A log for every notification. A rollout that succeeded, failed or was cancelled is also a `deployment` change. |
| Cloud Monitoring incidents through a Pub/Sub notification channel | A log and an `alert` change event. These are timeline events and don't page anyone; use the webhook channel to page. |
| LogEntries | Mapped as on `/gcp/logs` |
| Anything else | A log with source `gcp` |

**Cloud Build** finished states:

| State | Change | Alert type |
| --- | --- | --- |
| `SUCCESS` | succeeded | success |
| `FAILURE` | failed | error |
| `INTERNAL_ERROR` | failed (internal error) | error |
| `TIMEOUT` | timed out | error |
| `CANCELLED` | was cancelled | warning |
| `EXPIRED` | expired in the queue | warning |

- Queued and running builds are logs only.
- The service is the `_SERVICE_NAME` substitution, else `REPO_NAME`, else the trigger.
- The change text has the repository, branch, commit, duration, images, steps and the failure detail.
- The dedup key is `cloudbuild:<id>`.

**Cloud Deploy:**

- The title is `Deployed <pipeline> <release> to <target>`, `Failed to deploy …` or `Cancelled deploying …`.
- The service is the delivery pipeline, the env is the target and the version is the release.
- The change links to the rollout in the console.
- The dedup key is `clouddeploy:<resource>:<action>`.

**Monitoring incidents:**

- The title is `Triggered: <policy>` or `Resolved: <policy>`.
- The dedup key is `monitoring:<incident id>:<state>`.

### Alert webhook (`gcp-monitoring`)

| Incident | Opsvorn alert |
| --- | --- |
| `state: open` | Triggers an alert |
| `state: closed` | Resolves it |
| `incident_id` | Dedup key `gcp:incident:<id>`, so open and close match |
| Severity `CRITICAL`, `ERROR`, `WARNING` (schema 1.2) | critical, high, warning |
| No severity | The policy's `severity` or `priority` user label, else critical |
| `summary`, policy, condition, resource, metric | Summary `<policy>: <summary>`. The details list the policy, condition (threshold, duration, observed value), resource and its labels, metric and its labels, severity, start and end times, the policy's documentation (up to 4,000 characters), and links to the incident and the documentation. |
| `version: "test"` | Acknowledged, no alert |

An Error Reporting notification opens an alert for its error group:

- The summary is the notification's subject, else `<exception type>: <message> in <service>`.
- The dedup key is the error group link.

### Metrics poller

Each poll reads every metric type under the account's prefixes.

**Descriptors:**

- The metric descriptors of each prefix are refreshed every hour, or 10 minutes after a failure.
- A prefix can have up to 1,000 types.
- Opsvorn skips deprecated and pre-launch types and types that aren't numeric (strings, money).

**Names** follow Datadog's convention:

- A type becomes `gcp.<short>.<path>`, with `/` replaced by `.` and other characters by `_`.
- Known services have short names:

  | Prefix | Short | Default |
  | --- | --- | --- |
  | `compute.googleapis.com` | `gce` | ✓ |
  | `kubernetes.io` | `gke` | ✓ |
  | `run.googleapis.com` | `run` | ✓ |
  | `cloudfunctions.googleapis.com` | `cloudfunctions` | ✓ |
  | `cloudsql.googleapis.com` | `cloudsql` | ✓ |
  | `loadbalancing.googleapis.com` | `loadbalancing` | ✓ |
  | `pubsub.googleapis.com` | `pubsub` | ✓ |
  | `storage.googleapis.com` | `storage` |  |
  | `redis.googleapis.com` | `redis` |  |
  | `spanner.googleapis.com` | `spanner` |  |
  | `bigquery.googleapis.com` | `bigquery` |  |
  | `aiplatform.googleapis.com` | `aiplatform` |  |

- Other prefixes use the first label of the domain.

Examples:

- `compute.googleapis.com/instance/cpu/utilization` → `gcp.gce.instance.cpu.utilization`
- `run.googleapis.com/request_latencies` → `gcp.run.request_latencies`
- `custom.googleapis.com/checkout/orders` → `gcp.custom.checkout.orders`
- `agent.googleapis.com/memory/percent_used` → `gcp.agent.memory.percent_used`

There are no per-metric overrides. Google's paths already match Datadog's names.

**Kinds and alignment:** Opsvorn asks Google to align each series to the metric's sample period, a whole number of minutes from 1 minute to 1 hour.

| Google kind | Aligner | Opsvorn kind |
| --- | --- | --- |
| `GAUGE`, `INT64` or `DOUBLE` | `ALIGN_MEAN` | gauge |
| `GAUGE` and `BOOL` | `ALIGN_FRACTION_TRUE` (0 to 1) | gauge |
| `DELTA` or `CUMULATIVE` | `ALIGN_DELTA`: the increase in each period, so restarts of a cumulative counter don't show as drops | count |
| `DISTRIBUTION` | `ALIGN_DELTA`; gauge distributions are read raw | distribution: count, sum, min, max and the histogram buckets |

**Distribution min and max** come from `range` when Google sends it. Otherwise Opsvorn uses the edges of the outermost non-empty buckets.

**Units** are converted from UCUM, for example `s`, `ms`, `By`, `GiBy`, `By/s`, `%`, and `10^2.%` (a fraction). Annotations like `{request}` and `1` have no unit, except that a `1` metric whose name ends in `utilization` (GKE's `kubernetes.io/node/cpu/allocatable_utilization`, for example) is a fraction.

**Tags and hosts:**

- Each series gets the account's tags, the resource's user labels (up to 20), the resource labels and the metric labels, up to 48 tags in all, plus `region` derived from the zone or location.
- Series of a Cloud Run service or job, a Cloud Function, an App Engine service or a GKE container also get a `service` tag, from the `service_name`, `job_name`, `function_name`, `module_id` or `container_name` resource label. These are the labels the same resources' logs take their service from (GKE logs prefer the pod's `app` labels, which metrics don't carry). A `service` user label or account tag takes precedence.
- Compute Engine series use the VM name as their host, from the `instance_name` metric label or else the instance id.
- `k8s_node` series use the node name.

**Periods and late data:**

- A type is read up to the last whole period that ended at least its ingest delay ago. The delay is the descriptor's `metadata.ingestDelay`, capped at 10 minutes.
- **Each period is read once.** Opsvorn's metric store adds up points with the same series and timestamp, so reading a window again would double counts.
- A point that Google publishes later than its declared ingest delay is missed. This happens rarely, but Cloud Monitoring doesn't guarantee the delay.
- A read that fails is retried at the next poll from where it stopped, up to an hour back. At most one hour is read in one poll.
- The first poll reads two periods, or one interval if that's longer.

**Restarts:** the read position is kept in memory. After a restart, each type resumes at the account's last write, aligned to its period, so nothing is read twice. A period that wasn't published yet when the server stopped is skipped. A last write in the future, from clock skew, counts as now.

**Empty types:** a type without series is checked again after 30 minutes. A new service that starts sending can take that long to show up.

**Cardinality:**

- A type can return up to 20 pages of 10,000 series.
- A type with more than 2,000 series is grouped, from the next poll on, with a cross-series reducer. The reducer is the sum for counts and distributions and the mean for gauges.
- Opsvorn drops the highest-cardinality labels until the combinations fit. The poll's warning names them, for example "has 5,200 series: from the next poll it is grouped without instance_id".
- If Google refuses the grouping, the type is read ungrouped again.

**Requests:**

- Up to 8 types are read at a time.
- Opsvorn's requests to Google are paced at 1,200 a minute per account, with a burst of 50.
- Requests that fail with 429 or 5xx are retried 3 times with backoff, honouring `Retry-After` up to 20 s. The Overview's **Quota and cost** panel counts the 429s.
- A 401 fails the poll, and the next poll gets a new token.

The poll's message reads like `Read 2,085 metric points of 16 metric types and 4 instances in 180 ms`, followed by the first warning, if any. Since each period is read once, a poll run right after another one usually reads `No new metric points yet; read 4 instances (12 ms)`.

### VMs

Each poll lists the project's instances: up to 50 pages, and up to 20,000 hosts.

| Instance | Host field |
| --- | --- |
| `name` | Host name (`source: gcp`, no agent) |
| zone, region, `id`, machine type, status | Tags `zone`, `region`, `instance_id`, `instance_type`, `status` |
| Spot or preemptible | Tag `spot` or `preemptible` |
| Label `goog-k8s-cluster-name` | Tag `kube_cluster_name` |
| Labels, account tags | Tags (up to 50 in all) |
| Boot disk licenses | OS (`ubuntu-2404-noble`…) and platform |
| Machine type, CPU platform | Cores and CPU model |
| Internal, IPv6 and external IPs | IPs |
| `lastStartTimestamp` | Boot time |

A stopped, terminated or suspended instance stays listed, but it is marked as last seen when it stopped, or at least 31 minutes ago. Infrastructure therefore shows it as down.

Network tags aren't copied; labels are.

### Costs and quotas

Prices are from Google's pricing page in December 2026; check it for your account.

**Cloud Monitoring API reads** are billed per time series returned. The first million a month are free per billing account, then they cost $0.50 per million.

- Opsvorn counts each series returned, and at least one per request.
- 200 series every 120 s is 4.32 million series a month, which is about $1.66.
- **Test** estimates from the number of metric types, assuming one series each.
- The Overview's **Quota and cost** panel uses the series counted in each project's last poll.

**Quota:** 6,000 time series queries per minute per project. Each poll makes:

- one request per type, more with pages;
- the descriptor lists once an hour per prefix;
- one instance list.

Opsvorn's pacing (1,200 a minute) stays well below the quota.

**Routing and delivery:**

- **Cloud Logging** doesn't charge for routing to Pub/Sub. The logs still go to the `_Default` bucket and are billed there unless you add an exclusion to the `_Default` sink. That exclusion doesn't affect the `opsvorn-logs` sink.
- **Pub/Sub** charges $40 per TiB of throughput after the first 10 GiB a month per billing account. Publishing by the sink and delivery to Opsvorn both count, with a 1 KB minimum per request. A log entry is typically 1 to 2 KB.
- Listing Compute Engine instances is free.

## Limits

| Limit | Value |
| --- | --- |
| Request body | 16 MB (`OPSVORN_INTAKE_MAX_BODY_MB`), 64 MB decompressed |
| Records per request | 20,000; the rest are rejected and counted |
| Message length | 32,000 characters |
| Tags per log | The resource's tags plus up to 32 entry labels |
| Metric prefixes per project | 50 |
| Types per prefix | 1,000 |
| Series per type | 20 pages × 10,000, grouped above 2,000 |
| Catch-up after downtime | 1 hour |
| Instances per project | 20,000 |
| Push token keys refetch | at most once a minute for an unknown key id |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No logs | **Overview → Push endpoints** shows requests and the last error. Pub/Sub pushes only to public HTTPS URLs with a valid certificate (Google's rule). `gcloud pubsub subscriptions describe opsvorn-logs-push` shows the push endpoint. In the console, the subscription's metrics show push requests by response code. |
| `401` in the subscription's metrics | Check the key in the push URL, or the token settings. The audience must match `--push-auth-token-audience` exactly, and the push account must be listed under **Require signed pushes**. The Overview counts refused tokens. |
| `503` with signed pushes | Opsvorn can't reach `https://www.googleapis.com/oauth2/v3/certs`. Allow outbound HTTPS. |
| Messages in `opsvorn-dead-letter` | Opsvorn refused them 20 times. Look at them with `gcloud pubsub subscriptions pull opsvorn-dead-letter --limit=5`; the push endpoint's last error says why. |
| Logs arrive twice | GKE: send container logs either through Cloud Logging or through the collector, not both. Two sinks to the same topic also duplicate them. |
| Some logs missing | Data Access audit logs are excluded on purpose. Exclusion filters on `_Default` don't affect the `opsvorn-logs` sink. |
| No change events for deploys | Admin Activity audit logs are always on. Cloud Build and Cloud Deploy publish only to topics named `cloud-builds` and `clouddeploy-operations` in the same project. |
| An alert policy doesn't page | Add the `Opsvorn` channel to the policy. The channel's test button only logs. |
| **Test** fails | The message names the cause and the fix: API not enabled (`gcloud services enable monitoring.googleapis.com compute.googleapis.com`), role missing (`roles/monitoring.viewer`, `roles/compute.viewer`), or the key was deleted or disabled. |
| Creating the key fails | The organization forbids service account keys (`iam.disableServiceAccountKeyCreation`). When Opsvorn runs on Google Cloud, use impersonation instead. |
| A metric is missing | Is its service (prefix) selected? Empty types are checked every 30 minutes. Types with more than 2,000 series lose labels (see the poll warning). |
| Counts look low right after a restart | The period that wasn't yet published when Opsvorn stopped is skipped. See [Restarts](#metrics-poller). |
| The project is in error | The status shows the last error and the time of the next retry. A 401 gets a new token on the next poll. |

## Measured throughput

Measured on a busy 8-core laptop shared with other jobs. Requests ran in-process (Fastify inject, no network) into Opsvorn's real log store on embedded Postgres (PGlite).

| Path | Rate |
| --- | --- |
| `/gcp/logs`, one LogEntry per request as Pub/Sub pushes them, one at a time | 319–649 per second |
| The same with 8 concurrent pushes | 181–745 per second |
| Arrays of 500 wrapped messages (store-bound) | about 1,450 per second |
| Parse and convert only | 41–96 µs per message |

A production Postgres on a dedicated server is expected to be faster. Pub/Sub scales its pushes to the endpoint's acknowledgement rate.

To reproduce:

```sh
OPSVORN_TEST_WORKERS=2 pnpm --filter @opsvorn/server exec vitest run test/gcp-azure-throughput.test.ts
```

## What was tested

Tested by the server test suite (`apps/server/test/gcp-*.test.ts`), with payloads built from Google's documented formats and samples:

- **`gcp-logs.test.ts`** covers the mapping:
  - severities, trace and span ids (including decimal ones);
  - Cloud Run request and structured logs, GKE containers, events and nodes, Compute Engine, Cloud Functions, App Engine, Cloud SQL, load balancers and unknown types;
  - audit logs to changes: deploys, config changes, deletes, system events, failures, read-only and Kubernetes noise;
  - Pub/Sub wrappers, unwrapped deliveries and bad base64;
  - Cloud Build, Cloud Deploy and Monitoring notifications;
  - alert payloads 1.1 and 1.2 and Error Reporting;
  - the OIDC checks: audience, issuer, expiry, email, signer, key rotation, unreachable Google.
- **`gcp-intake.test.ts`** covers the endpoints:
  - acks and their headers, key sources and gzip;
  - permanent failures acknowledged, storage outages not acknowledged;
  - changes once per operation, signed pushes with a local key set;
  - the alert webhook opening and resolving, the console test, Error Reporting and unknown tokens;
  - the Overview.
- **`gcp-poller.test.ts`** goes through the cloud-accounts API (test, create, poll) against a fake Cloud Monitoring and Compute Engine API:
  - JWT sign-in, metadata server, impersonation;
  - test messages for disabled APIs, missing roles and rejected keys;
  - gauges, deltas and distributions with tags; instances as hosts;
  - 401 handling;
  - each period read once, empty types, grouping, restart resume.

Other checks:

- The wizard's commands were rendered for every option, and the shell blocks pass `bash -n`.
- The Terraform module passes `terraform validate` (Terraform 1.17, Google provider 8.12).

**Expected but not tested against Google:**

- Real Pub/Sub deliveries.
- Tokens signed by Google itself; the same checks run on locally signed tokens.
- The live Cloud Monitoring and Compute Engine APIs.
- Applying the Terraform module or running the commands in a real project.
- Prices and quotas.

## Try it locally

`apps/server/scripts/dev-gcp-azure.ts` starts an in-memory Opsvorn with fake Google Cloud and Azure APIs, a project and a subscription, an hour of backfilled data and live traffic:

```sh
PORT=4007 pnpm --filter @opsvorn/server exec tsx scripts/dev-gcp-azure.ts
```

Sign in as `dev@example.com` / `opsvorn-dev-pass`, then open **Data sources → Cloud → Google Cloud**. The script prints an ingest key.

To push a log by hand (any Opsvorn, with an ingest key):

```sh
ENTRY='{"logName":"projects/demo/logs/run.googleapis.com%2Fstderr","resource":{"type":"cloud_run_revision","labels":{"project_id":"demo","service_name":"checkout","revision_name":"checkout-00042-abc","location":"us-central1"}},"severity":"ERROR","textPayload":"payment declined"}'
curl -si "http://localhost:4007/gcp/logs?api_key=$OPSVORN_KEY" -H 'content-type: application/json' \
  -d "{\"message\":{\"data\":\"$(printf '%s' "$ENTRY" | base64 | tr -d '\n')\",\"messageId\":\"1\"},\"subscription\":\"projects/demo/subscriptions/opsvorn-logs-push\"}"
```

The answer is `204` with `x-opsvorn-records-accepted: 1`. The log appears in Logs with service `checkout`, version `checkout-00042-abc` and status error.
