# Microsoft Azure

Opsvorn gets Azure data in four ways:

- Diagnostic settings stream logs to an Event Hub, and a small Opsvorn function forwards them.
- Event Grid pushes resource changes.
- Azure Monitor action groups call Opsvorn's alert webhook.
- Opsvorn polls Azure's APIs for metrics and VMs.

The forwarder is the only Opsvorn code that runs in your subscription.

| Signal | How it reaches Opsvorn | What it becomes |
| --- | --- | --- |
| Logs | Diagnostic settings → Event Hub `opsvorn-logs` → the forwarder (an Azure Function) → `POST /azure/logs` | Logs. Service, host and tags come from the resource id and the record. |
| Traces | Application Insights `AppRequests` and `AppDependencies` rows, on the same path | Spans in APM, with their W3C trace ids. `AppTraces`, `AppExceptions` and `AppEvents` rows become logs on the same traces. |
| Change events | The Activity Log, on the same path. Event Grid resource events of the subscription → `POST /azure/eventgrid`. | Change events (deployments, config and infrastructure changes) on the service's timeline. Service Health and Resource Health notices become alert events. |
| Alerts | An action group webhook with the common alert schema → `POST /api/v1/integrations/<token>/azure-monitor` | Opsvorn alerts that page the service's on-call |
| Metrics | Opsvorn polls Azure Monitor (`metrics:getBatch`) | Metrics named `azure.<type>.<metric>`, the names Datadog uses |
| VMs | Opsvorn lists virtual machines and scale set instances | Hosts in Infrastructure, running or stopped |

```mermaid
flowchart LR
  subgraph subscription["Your Azure subscription"]
    resources["Resources and Application Insights"] -->|"diagnostic settings"| hub[("Event Hub opsvorn-logs")]
    activity["Activity Log"] -->|"diagnostic setting"| hub
    hub --> fwd["Function OpsvornForwarder"]
    arm["Resource Manager"] --> grid["Event Grid"]
    rules["Alert rules"] --> group["Action group opsvorn"]
    apis["Azure Monitor, Resource Manager and Compute APIs"]
  end
  fwd -->|"HTTPS, gzip"| L["Opsvorn: POST /azure/logs"]
  grid -->|"webhook"| G["Opsvorn: POST /azure/eventgrid"]
  group -->|"webhook"| A["Opsvorn: /api/v1/integrations/&lt;token&gt;/azure-monitor"]
  P["Opsvorn poller"] -->|"every 2 minutes"| apis
```

Contents: [Set up](#set-up) · [Reference](#reference) · [Limits](#limits) · [Troubleshooting](#troubleshooting) · [Measured throughput](#measured-throughput) · [What was tested](#what-was-tested) · [Try it locally](#try-it-locally)

## Set up

### With the wizard (recommended)

Open **Data sources → Cloud → Microsoft Azure → Set up**. The wizard fills your values into every command. Steps 2 to 4 appear only for the signals that need them:

1. **Choose what to send:** Logs and traces, Change events, Alerts, Metrics and VMs. Also enter the subscription ID and choose how to set up, with the Azure CLI or Bicep. Logs need a resource group and a region for the Event Hub, and can also stream the subscription's Activity Log.
2. **Create an ingest key,** or paste one you have (only admins can create keys). The forwarder keeps it in its app settings and sends it in a header. Event Grid sends it in the endpoint URL.
3. **Choose the service to page.** The wizard creates its Azure Monitor integration. Only admins can create integrations and see their URLs; other users are asked to get the URL from an admin.
4. **Choose how Opsvorn signs in for metrics.** On a [server with several organizations](../../deploy/hosted/README.md) it is always a service principal, and the wizard skips this step. Otherwise you have a choice:
   - **Service principal:** an `opsvorn-metrics` service principal with the Monitoring Reader role. Opsvorn stores its client secret encrypted.
   - **Opsvorn runs on Azure:** the managed identity of the VM, App Service or container app running Opsvorn gets the role, so there is no secret to store or rotate. On AKS, choose workload identity when adding the subscription ([Sign-in](#sign-in)).
5. **Run the commands** in Cloud Shell (Bash), or **deploy the Bicep files**. Both download the template from `https://opsvorn.example.com/install/azure.json`. The commands are in [What the commands create](#what-the-commands-create).
6. **Add the subscription to Opsvorn** for metrics and VMs: the client ID, secret and tenant that the service principal command printed, and the resource types to read. The step tests the connection.
7. **Check that data arrives.** Logs, Activity Log, Traces, Event Grid, Alerts and Metrics each turn green when their first data arrives. Logs, Event Grid and Metrics also show their last error.

Afterwards, **Data sources → Cloud → Microsoft Azure** has three tabs:

- **Overview:** log records, spans, change events, alerts and metric points, and charts of the resource types that report. Also the log categories, requests and errors per push endpoint, recent changes and alerts, and the quota and cost of each polled subscription. The counters cover the time since the Opsvorn server started.
- **Subscriptions:** add, test, poll now, pause, edit and remove polled subscriptions. Responders can poll now; the other actions are for admins.
- **Set up:** the wizard again.

### With Bicep

The template in [`deploy/azure/bicep`](../../deploy/azure/README.md) creates the Event Hub and the forwarder. `main.json` is the same template compiled to ARM JSON; Opsvorn serves it without sign-in at `/install/azure.json`, also for the portal's **Deploy a custom template**. The README covers:

- [Deploying it](../../deploy/azure/README.md#1-deploy-the-hub-and-the-forwarder), with its parameters and costs
- [Deploying the forwarder code yourself](../../deploy/azure/README.md#2-deploy-the-forwarder-code-yourself)
- [Sending the logs of existing resources](../../deploy/azure/README.md#3-send-the-logs-of-existing-resources)
- [AKS container logs](../../deploy/azure/README.md#4-aks-container-logs)
- [Checking it works](../../deploy/azure/README.md#5-check-it-works)

With **Set up with: Bicep**, the wizard also writes:

- **`opsvorn.bicepparam`:** the template's parameters. It reads the ingest key from the `OPSVORN_INGEST_KEY` environment variable, so the key isn't saved in a file.
- **`opsvorn-extras.bicep`,** for change events and alerts: the Event Grid system topic `opsvorn-arm-events` with the event subscription `opsvorn`, and the action group `opsvorn`. It is deployed as `opsvorn-extras` in the same resource group. A subscription has only one system topic for its resource events; if it already has one, add the event subscription to that topic instead.
- A diagnostic setting to copy into the templates of your resources.

### What the commands create

| Block | Resources |
| --- | --- |
| Variables | Selects the subscription and creates the resource group if needed. |
| Event Hub and forwarder | Downloads the template and deploys it as `opsvorn`. It creates an Event Hubs namespace `<prefix>-ehns-<suffix>` (Standard, 1 throughput unit) with the hub `opsvorn-logs` (4 partitions, 1 day of retention). It also creates the rules `opsvorn-diagnostics` (Manage, Listen, Send, for diagnostic settings) and `opsvorn-forwarder` (Listen only, for the function), a storage account, a Windows Consumption plan, and the Function App `<prefix>-fwd-<suffix>` running `OpsvornForwarder`. With **Stream the Activity Log**, a subscription diagnostic setting `opsvorn` sends all eight Activity Log categories to the hub. |
| Diagnostic settings | A setting `opsvorn` with every log category (`allLogs`) on each App Service and Functions app of a resource group, and one with the five Application Insights categories on an Application Insights resource. |
| Change events | Registers `Microsoft.EventGrid`. Creates the event subscription `opsvorn` on the subscription for `ResourceWriteSuccess`, `ResourceWriteFailure`, `ResourceDeleteSuccess`, `ResourceDeleteFailure` and `ResourceActionSuccess`, delivered to `$OPSVORN/azure/eventgrid?api_key=…`. |
| Action group | Action group `opsvorn` with a webhook to the integration URL and the common alert schema on. |
| Alert rules | Example commands that add the action group to a metric alert rule and to an Activity Log alert rule. |
| Metrics reader | Registers `Microsoft.Insights`. Creates the service principal `opsvorn-metrics` with Monitoring Reader on the subscription, or gives Opsvorn's managed identity that role. |

`<suffix>` is unique to the resource group, and `<prefix>` defaults to `opsvorn`. Deploying the template needs Contributor on the resource group. Streaming the Activity Log also needs Owner, Contributor or Monitoring Contributor on the subscription.

### Diagnostic settings

- **Same region:** a diagnostic setting can only send to an Event Hub in its resource's region. Deploy the template once per region you collect from.
- **Five per resource:** a resource can have at most five diagnostic settings.
- **Categories:** `allLogs` sends every category. Some resource types have no `allLogs` group; list their categories with `az monitor diagnostic-settings categories list --resource <id>` and name them. The categories Opsvorn maps specifically are in [Resource log categories](#resource-log-categories).
- **Many resources:** to cover a whole subscription or management group, assign Azure's built-in policy initiative that enables resource logging to an Event Hub.
- **Application Insights:** only workspace-based resources have diagnostic settings. Add the setting on the Application Insights resource, with `AppRequests`, `AppDependencies`, `AppTraces`, `AppExceptions` and `AppEvents`.
- **AKS container logs** don't go through diagnostic settings. Export the `ContainerLogV2` table of the Log Analytics workspace to the hub, or run an OpenTelemetry Collector on the cluster (see the AKS guide in **Data sources → Get started**).
- **Delay:** after a diagnostic setting is created, data should start flowing within 90 minutes.

### Change events

Changes come two ways; use either or both:

- **The Activity Log** (with Logs and **Stream the Activity Log**): writes, deletes and actions arrive a few minutes after the change. The Activity Log also brings Service Health and Resource Health notices. To add other subscriptions to the same hub, deploy `activity-log.bicep` in each one.
- **Event Grid** (Change events): resource writes, deletes and actions of the subscription arrive within seconds.

Both carry the operation's correlation id, so Opsvorn stores a change seen both ways once.

When the event subscription is created, Event Grid checks the endpoint. It sends a validation event, and Opsvorn answers with the validation code, so Opsvorn must be reachable over HTTPS from Azure at that moment. The endpoint URL carries the ingest key. Event Grid returns the full URL only through its `getFullUrl` action, so reading the event subscription doesn't show the key.

### Alerts

The wizard creates an Opsvorn integration of type `azure-monitor` on the service to page, and the action group `opsvorn` with a webhook to the integration's URL. Add the action group to each alert rule that should page:

```sh
AG=$(az monitor action-group show --resource-group opsvorn-logs --name opsvorn --query id -o tsv)
az monitor metrics alert update --resource-group MY_RG --name MY_RULE --add-action "$AG"
az monitor activity-log alert action-group add --resource-group MY_RG --name MY_RULE --action-group "$AG"
```

In the portal: **Monitor → Alerts → Alert rules → a rule → Edit → Actions → Select action groups → opsvorn**.

- Keep the common alert schema on. Opsvorn also reads the older metric, log search and Activity Log payloads, and budget notifications.
- The rule's severity sets the alert's severity: Sev0 is critical, Sev1 high, Sev2 warning, Sev3 and Sev4 info.
- An alert resolves in Opsvorn when Azure resolves it. Log search alerts with the older payload never resolve.
- The action group's **Test** button sends a sample alert, which opens and pages like a real one.

### Metrics and VMs

**Subscriptions → Add subscription** asks for:

- A name and the subscription ID.
- How to sign in: a service principal and its client secret, Opsvorn's managed identity, or workload identity. See [Sign-in](#sign-in).
- The resource types to read, and other ARM types with platform metrics (like `microsoft.network/frontdoors`).
- Optionally, the resource groups to read and resource tags to match. All the tags must match; an empty value matches any value.
- How often to poll, and how far back to catch up.
- Whether to list virtual machines in Infrastructure.
- Tags added to every metric and VM of the subscription.

**Test connection** signs in, reads the subscription and lists its resources, then shows:

- What it found, for example `Connected to subscription "Production" as service principal 22222222-2222-2222-2222-222222222222: 42 resources to poll (Virtual machines 12, App Service and Functions 9, Storage accounts 8, Azure SQL databases 6, …).`
- A failure with its fix:
  - The secret is wrong or expired.
  - The application or tenant doesn't exist.
  - The identity lacks Monitoring Reader on the subscription.
  - `Microsoft.Insights` isn't registered.
  - The subscription is disabled.
  - See [Troubleshooting](#troubleshooting).
- A monthly estimate of API calls and cost, assuming 30 metrics per resource type.

The same accounts can be managed through the API (admin role) at `/api/v1/cloud/accounts`:

```sh
curl -X POST "$OPSVORN/api/v1/cloud/accounts" -H "authorization: Bearer $OPSVORN_API_KEY" -H 'content-type: application/json' -d '{
  "provider": "azure",
  "name": "production",
  "config": { "subscriptionId": "00000000-0000-0000-0000-000000000000", "auth": "client_secret",
              "tenantId": "11111111-1111-1111-1111-111111111111", "clientId": "22222222-2222-2222-2222-222222222222",
              "resourceTypes": ["microsoft.compute/virtualmachines", "microsoft.web/sites", "microsoft.sql/servers/databases"],
              "intervalSeconds": 120, "collectVirtualMachines": true },
  "secrets": { "clientSecret": "…password printed by az ad sp create-for-rbac…" },
  "tags": { "env": "production" }
}'
```

`POST /api/v1/cloud/accounts/test` takes the same body and runs the connection test without saving. `POST /api/v1/cloud/accounts/<id>/poll` polls now; it needs only the responder role.

| Config field | Values |
| --- | --- |
| `subscriptionId` | Required. The subscription GUID. |
| `auth` | `client_secret` (the default; needs `tenantId`, `clientId` and the `clientSecret` secret), `managed_identity` or `workload_identity` |
| `tenantId` | The directory GUID, or a domain like `contoso.onmicrosoft.com` |
| `clientId` | The application (client) ID. With a managed identity, only for a user-assigned one. |
| `resourceTypes` | 1 to 100 lower-case ARM types. The default is the first 15 rows of [Resource types](#resource-types). |
| `resourceGroups` | Up to 100. Empty means every group. |
| `resourceTags` | Up to 20 tags that a resource must all have. An empty value matches any value. |
| `intervalSeconds` | 60 to 3600. The default is 120. |
| `backfillMinutes` | 0 to 360. How far back the first poll reads, and how far a poll catches up after a gap (at least two intervals). The default is 15. |
| `collectVirtualMachines` | List VMs and scale set instances as hosts. The default is true. |

#### Sign-in

| `auth` | Where Opsvorn gets a token | Needs |
| --- | --- | --- |
| `client_secret` | Entra ID's token endpoint for the tenant (`login.microsoftonline.com`), with the client secret | A service principal with Monitoring Reader. `az ad sp create-for-rbac` prints `appId` (the client ID), `password` (the secret) and `tenant`. The secret expires after a year; renew it with `az ad sp credential reset --id <appId>` and update it in Opsvorn. |
| `managed_identity` | The identity endpoint of App Service and Container Apps (`IDENTITY_ENDPOINT` and `IDENTITY_HEADER`), else the VM's instance metadata service (`169.254.169.254`) | A system-assigned identity, or a user-assigned one given by `clientId`, with Monitoring Reader |
| `workload_identity` | Entra ID, exchanging the pod's federated token (`AZURE_FEDERATED_TOKEN_FILE`, read again for each token) | AKS workload identity: the pod label `azure.workload.identity/use: "true"` and a service account annotated with the client ID. `tenantId` and `clientId` default to `AZURE_TENANT_ID` and `AZURE_CLIENT_ID`; `AZURE_AUTHORITY_HOST` is honoured. |

Monitoring Reader can read every resource's configuration and metrics, but can't change anything.

## Reference

### Endpoints

| Endpoint | Sent by | Body |
| --- | --- | --- |
| `POST /azure/logs` | The forwarder | Diagnostic-settings records: `{"records": [...]}` envelopes |
| `POST /azure/eventgrid` (and `OPTIONS`) | An Event Grid event subscription | Event Grid schema or CloudEvents 1.0 events |
| `POST /api/v1/integrations/<token>/azure-monitor` | An action group webhook | An alert in the common alert schema, or an older alert payload |

The push endpoints are at the server root, not under `/api/v1`.

**Ingest key:**

- Opsvorn reads it from the `X-Opsvorn-Key` or `DD-API-KEY` header, else from `Authorization` (`Bearer <key>`, Basic with the key as the password, or the bare key), else from `?api_key=`.
- The forwarder sends `Authorization: Bearer <key>`. The wizard puts the key in Event Grid's endpoint URL (`?api_key=`).
- A JWT in `Authorization` is an Entra ID token that Event Grid adds when the event subscription uses Entra authentication, never the key. Opsvorn doesn't check it; the key authenticates.
- The alert webhook is authenticated by the integration token in its path. The bearer token of a secure webhook is ignored.

**Accepted bodies on `/azure/logs`:**

- The diagnostic-settings envelope `{"records": [...]}`. Several envelopes can follow each other, which is how the forwarder sends an Event Hubs batch, one per line.
- Arrays of records or envelopes, and NDJSON records.
- Log Analytics data export rows (`ContainerLogV2`, `AppRequests`…), whose columns sit at the top level.
- Whitespace, commas and a byte-order mark between values are ignored. A value that doesn't parse is skipped (an unterminated one up to the end of its line); Opsvorn keeps every other value and reports `invalid JSON at byte N`.
- Bodies can be gzip-compressed (`content-encoding: gzip`).

**Accepted bodies on `/azure/eventgrid`:**

- An array of Event Grid schema events (`id` and `eventType` are required), or one event.
- CloudEvents 1.0 batches (`application/cloudevents-batch+json`) and single events (`id`, `type` and `specversion` are required). In binary mode, the attributes come in `ce-*` headers and the body is the data. Data can be in `data` or `data_base64`.
- Up to 10,000 events per request. Event Grid sends one event per request unless batching is turned on, and at most 5,000.

**Handshakes:**

- **Event Grid schema:** a `Microsoft.EventGrid.SubscriptionValidationEvent` gets `{"validationResponse": "<code>"}`, which completes the subscription.
- **CloudEvents schema:** an `OPTIONS` request with `WebHook-Request-Origin` gets `200` with `WebHook-Allowed-Origin` set to that origin and `WebHook-Allowed-Rate: *`.

### Responses and retries

`/azure/logs` and `/azure/eventgrid` answer `200` with counts:

```json
{ "received": 24, "accepted": 23, "rejected": 1, "errors": ["record is not a JSON object"], "logs": 21, "spans": 2, "changes": 1 }
```

`errors` has up to 10 reasons. `changes` is the number of change events submitted; a change already stored (from the Activity Log or Event Grid, or a retry) is stored once. `/azure/eventgrid` answers without `logs` and `spans`.

| Situation | Response | The forwarder then | Event Grid then |
| --- | --- | --- | --- |
| Stored (all or some records) | `200` with the counts | Logs them and checkpoints | Done |
| Records Opsvorn can't store: not JSON objects, older than log retention, Application Insights rows without ids, beyond 20,000 in a request | `200`, counted in `rejected` with the reason in `errors` | Logs `Opsvorn rejected N records: …` | Done |
| No valid JSON in the body, or a delivery without events | `400` | Drops the request (`dropped N events: …`) | Doesn't retry: drops the events, or dead-letters them if you configured that |
| Body over the limit | `413` | Splits the request in two, down to single events, and drops an event that is still too large | Doesn't retry |
| Missing or wrong ingest key | `401` | Fails the invocation (`check OPSVORN_INGEST_KEY`), and the trigger retries the batch. Events wait in the hub until you fix the key or its retention ends. | Doesn't retry: drops the events, or dead-letters them |
| An API key without the responder role | `403` | Fails the invocation, like `401` | Doesn't retry |
| Storage is down | `503`, `retry-after: 30` | Retries up to 5 times in 4 minutes, then fails the invocation, and the trigger retries the batch | Retries after 30 s or more, for up to 24 hours |
| An unexpected error | `500` | Retries, like `503` | Retries |

**The forwarder** (`deploy/azure/forwarder`, plain JavaScript without dependencies, Node.js 22 or later):

- Reads up to 100 events per invocation from the hub's `$Default` consumer group.
- Joins the events' envelopes into requests of up to 4 MB before compression, gzipped.
- Retries status 0 (network errors and its 30 s timeout), 408, 429 and 5xx with backoff from 1 to 30 s. It honours `Retry-After` up to 60 s.
- Gives up after 5 attempts or 4 minutes. The invocation then fails, and the trigger retries the whole batch after 10 s, then with backoff up to 5 minutes, without a limit. The checkpoint doesn't move until the batch gets through.
- Remembers the requests Opsvorn accepted for an hour, so a retried batch doesn't send them again.
- Logs one line per invocation, for example `Opsvorn forwarder: 12 events in 1 request, 480 records accepted, 0 rejected`.

**Event Grid** waits 30 s for an answer. It retries after 10 s, 30 s, 1, 5, 10 and 30 minutes, 1, 3 and 6 hours, then every 12 hours, until 30 attempts or 24 hours (both configurable on the event subscription). It may skip retries and delay deliveries to an endpoint that keeps failing.

### Resource logs → Opsvorn logs

Every record of the diagnostic-settings schema maps like this. [Resource log categories](#resource-log-categories) refine some of them.

| Record | Opsvorn log |
| --- | --- |
| `time` (or `TimeGenerated`, `timeStamp`, `timestamp`, `properties.time`) | Timestamp. The time received when missing, or when more than 10 minutes in the future. |
| `resourceId` | Service: the resource name. Source: `azure.<provider>`, for example `azure.web` or `azure.sql`. Tags `subscription_id`, `resource_group`, `resource_provider`, `resource_type`, `resource_name` and `resource_parent` (the parent of nested types, like the SQL server of a database), all lower-cased. |
| `category` (or `Category`, `Type`) | Tag `category`, lower-cased |
| `location` | Tag `location` |
| `level`, or a `Level`, `level`, `severityLevel`, `LogLevel` or `CustomLevel` property | Status. Critical, fatal, emergency and alert → critical; error → error; warning → warn; informational, information, info and notice → info; verbose and debug → debug; trace → trace. Numbers are read as Application Insights severities (0 to 4). |
| `resultType`, `resultSignature` | When no level says otherwise, a result type containing fail, error or exception is an error. An HTTP status in `resultSignature` sets the status: 5xx → error, 4xx → warn. |
| `resultDescription`, or a `message`, `Message`, `msg`, `log`, `ResultDescription` or `description` property | Message. Without one, `<operationName> <resultType> <resultSignature>`, else the category. |
| `operationName`, `operationVersion`, `resultType`, `resultSignature`, `correlationId`, `tenantId`, `durationMs`, `level` | `azure.*` attributes (`azure.operation_name`…), with the lower-cased resource id in `azure.resource_id` |
| `callerIpAddress`, `durationMs` | `network.client.ip`, `duration` (milliseconds) |
| `identity` | `usr.name`, `usr.id` and `usr.email` from the claims, and a compact `azure.identity` (authorization and the useful claims) |
| Other `properties` | Attributes. A property that collides with `azure` or a standard attribute moves under `properties`. |

Log Analytics export columns that only describe the export (`_*`, `SourceSystem`, `TenantId`, `Type`…) are dropped. A record that is a plain string becomes an info log with source `azure`.

### Resource log categories

| Category | What Opsvorn does |
| --- | --- |
| `AppServiceHTTPLogs` | Message `POST /api/pay?id=1 503 250ms`; status from the HTTP status; host `ComputerName`; `http.method`, `http.url`, `http.status_code`, `http.useragent`, `http.referer`, `network.client.ip`, `network.bytes_read`, `network.bytes_written`, `duration` |
| `AppServiceConsoleLogs` | The generic mapping, with host `Host` and `container.id` |
| `AppServiceAppLogs` | Message `Message`; `logger.name`, `error.kind` and `error.stack` |
| `FunctionAppLogs` | The property level wins over the envelope's, with .NET numbers (`levelId` 0 to 5); service is the app name, host the role instance; `error.*` from the exception |
| AKS `kube-audit`, `kube-audit-admin` | Message `<verb> <uri> → <code> (<user>)`; 5xx → error, 401 and 403 → warn; the audit event under `audit`; tag `kube_namespace` |
| AKS `kube-apiserver` and the other control-plane categories | The klog level of each line (`I`, `W`, `E`, `F`) and `kubernetes.pod_name` |
| `ContainerLogV2`, `ContainerLog` (a Log Analytics export) | Message `LogMessage` (`LogEntry` in `ContainerLog`). A JSON object message gives its `message`, `msg` or `log` (else the whole object), and its `level` or `severity` sets the status. The `LogLevel` column overrides the status. Service the container name; host the node; tags `kube_container_name`, `kube_namespace`, `pod_name`; `container.id`; source `azure.containerservice` |
| Azure SQL `Errors` | Message `Message`, else `SQL error <n> in <db>`. Status by severity: 20 and up → critical, 16 to 19 → error, 11 to 15 → warn, lower → info, none → error. `db.system: mssql`, `db.name`, `error.kind`. |
| Azure SQL `Deadlocks`, `Timeouts`, `Blocks` | `Deadlock in <db>` and `Query timeout in <db>` are errors; `Blocked process (<mode> lock) for <n>ms in <db>` warns |
| Azure SQL `SQLSecurityAuditEvents` | `<action>: <statement>`; a failed action warns |
| Key Vault `AuditEvent` | `<operation> <id> → <HTTP status> <result signature>`, with the status from the HTTP status; `http.status_code`, `http.url` (`requestUri`) and `http.useragent` (`clientInfo`) |
| `ApplicationGatewayAccessLog` | `<method> <uri> <status> <ms>ms`; host the gateway instance |
| `ApplicationGatewayFirewallLog`, `FrontDoorWebApplicationFirewallLog` | `WAF <action> rule <id>: <message>`; Block and Deny warn |
| `FrontDoorAccessLog`, `AzureCdnAccessLog` | Access-log message; status 0 (no response) is an error |
| `FrontDoorHealthProbeLog` | `Health probe <verb> <url> → <status> <result>`; a failed probe warns |
| `NetworkSecurityGroupFlowEvent` | One log per flow tuple, `Allowed tcp 10.0.0.4:51234 → 10.0.1.5:443 (rule)`, with `network.*`. Up to 2,000 tuples per record. Network Watcher writes flow logs to a storage account, so they only arrive if you forward them yourself. |
| Activity Log categories | See [Activity Log → change events](#activity-log--change-events) |
| `AppRequests`, `AppDependencies`, `AppTraces`, `AppExceptions`, `AppEvents` | See [Application Insights](#application-insights) |
| Any other category | The generic mapping above, with every property kept |

The Overview's **Log categories** panel counts records per category, and links each to its logs.

### Application Insights

Rows of workspace-based Application Insights, sent by its diagnostic setting (columns under `properties`) or exported from Log Analytics (columns at the top level), map the same way.

**Ids:**

- The trace id is `OperationId` when it is 32 hex characters. Request ids of the form `|<trace>.<span>.` are unwrapped.
- The span id is `Id` when it is 16 hex characters.
- Older hierarchical ids are hashed (SHA-256), the same way for a row and its children, so parentage survives.
- The parent is `ParentId`, unless it is empty or a trace id (the operation id, or any 32 hex characters), which makes the row a root.
- A row without an id is rejected with the reason.

**Spans** (`AppRequests` and `AppDependencies`):

| Column | Span |
| --- | --- |
| `AppRoleName`, `AppRoleInstance`, `AppVersion` | Service, host, version |
| `TimeGenerated`, `DurationMs` | Start and duration |
| `Success: false` | Error status, `Result code <code>` |
| `Name`, `Url`, `ResultCode` (requests) | A server span with `http.method`, `http.url`, `http.status_code` (a result code outside 100 to 599 goes to `appinsights.result_code`); the client IP, geo, browser, OS, `usr.id`, `usr.name` and `session.id` |
| `DependencyType`, `Target`, `Data` (dependencies) | `InProc` is internal; Service Bus, Event Hubs, queues, Kafka and RabbitMQ are producers; others are clients. HTTP dependencies set `http.method`, `http.url` (the `Data`) and `http.status_code`. SQL, Cosmos DB, Redis, PostgreSQL, MySQL and MongoDB set `db.system`, `db.statement` (the `Data`) and `db.name` (after `\|` in the target). Messaging sets `messaging.*`. `peer.service` is the target, up to any `\|`. |
| `Properties`, `Measurements`, `ItemCount` | Attributes; `appinsights.item_count` when the row stands for more than one item (sampling); and `cloud.provider: azure` |
| `SyntheticSource`, `SDKVersion` | `synthetic.source`, `telemetry.sdk.version` |

**Logs** (source `azure.appinsights`, on the row's trace and span):

- `AppTraces`: the message, with the status from `SeverityLevel`.
- `AppExceptions`: `<type>: <message>`, an error (a warning when its severity is lower), with `error.kind`, `error.message`, `error.stack`, `appinsights.problem_id` and `code.function`.
- `AppEvents`: `Event: <name>`.

### Activity Log → change events

The Activity Log arrives as resource logs with source `azure.activity_log` and tag `event_category`. Its message is `<operation> on <resource>: <result> by <caller>`, where `<resource>` is the resource name, else the resource group or subscription. Records other than Administrative ones use their own `properties.message` instead when it says something else. The status is the record's level, else error for a failure and info otherwise.

Successful records (result `Success` or `Succeeded`) also become change events titled `<operation> on <resource>`:

| Record | Change kind | Example title |
| --- | --- | --- |
| `Microsoft.Resources/deployments/write`; App Service and slot swaps, deployments, publishes, one, zip and MS deploys and function trigger syncs; AKS cluster and node pool upgrades | `deployment` | `Microsoft.Web/sites/slots/slotsswap/action on checkout` |
| Writes, deletes and actions on config, app settings, connection strings, role assignments and definitions, policy assignments, definitions and exemptions, diagnostic settings, tags, locks, firewall rules, security rules, access policies, settings and secrets | `config` | `Microsoft.Authorization/roleAssignments/write on checkout-rg` |
| Every other write, delete or action | `infrastructure` | `Microsoft.Compute/virtualMachines/delete on web-01` |
| Autoscale scale-ups and scale-downs | `infrastructure` | `Microsoft.Insights/AutoscaleSettings/Scaleup/Action on web-autoscale` |

The operation is written as `properties.message` has it when that names the same operation, which keeps ARM's casing.

**Skipped:**

- Results other than `Success` and `Succeeded`, such as `Start`, `Accept` and `Failure`.
- Read-like actions: `list*`, `read`, `validate`, `audit*` (including `auditIfNotExists`), `deployIfNotExists`, `check*`, `get*`, `search*`, `query`, `generate*`, `export*` and `preflight*`, and any `…/read` operation.

**Alert type:** deletes are warnings, deployments successes, everything else info.

**Change fields:**

- **Text:** the resource, the operation with its result, the caller and the correlation id.
- **Tags:** `subscription_id`, `resource_group`, `resource_provider`, `resource_type`, `resource_name`, `location` and `operation`.
- **Link:** the resource in the portal (none for deletes).
- **Dedup key:** `arm:<correlationId>:<operation>:<resourceId>`, lower-cased, the same key Event Grid uses. A change seen in both, or delivered twice, is stored once. A record without a correlation id or resource uses `activity:<eventDataId>`.

**Service Health** records become `alert` change events titled `Azure <incident type>: <title> (<stage>)`, for example `Azure action required: …`, by `Azure Service Health`:

- Resolved notices (stage Resolved, Complete, Completed, RCA, Canceled or Cancelled) are successes, incidents errors, action-required and security notices warnings, and others info.
- They link to the notice in Azure (`https://app.azure.com/h/<tracking id>/…`) and carry the tags `azure_service`, `incident_type`, `tracking_id` and `stage`.
- Each communication (or stage) of a notice is kept once.

**Resource Health** records become `alert` change events titled `<resource> is <status>: <title>`, on the resource's service, by `Azure Resource Health`, with the tags `health_status` and `cause`. Available and resolved are successes, unavailable an error, and degraded a warning.

### Event Grid events

Every event becomes a log with source `azure.eventgrid`, tag `event_type`, the event's id, type, subject, topic, schema and data version under `azure.*` (`azure.event_id`…), and its data under `data` (`data_base64` is decoded). The Overview counts events per type.

| Event type | Change event |
| --- | --- |
| `Microsoft.Resources.ResourceWriteSuccess`, `ResourceDeleteSuccess`, `ResourceActionSuccess` | A change titled `<operation> on <resource>`, with the same kinds and skips as the Activity Log, and the same dedup key. The log reads `<operation> on <resource>: Success by <caller>`. |
| `Microsoft.Resources.Resource*Failure`, `Resource*Cancel` | None. The log is an error (failure) or a warning (cancel). |
| `Microsoft.Web.SlotSwapCompleted`, `SlotSwapFailed` | A `deployment`: `Slot swap on <app>: <source slot> → <target slot>`, a success, or `Slot swap failed on <app>…`, an error |
| `Microsoft.Web.AppUpdated` | `App settings changed on <app>` (`config`), or `<app> <action>`, like `checkout restarted` (`infrastructure`; a stop is a warning) |
| `Microsoft.Web.AppServicePlanUpdated` | Once the update completes: `App Service plan <plan> updated (<sku> × <capacity>)` (`infrastructure`) |
| `Microsoft.ContainerRegistry.ImagePushed`, `ChartPushed` | A `deployment`: `Image pushed: <repository>:<tag>`, on the service named after the repository's last segment, at version `<tag>` |
| `Microsoft.ContainerService.NodePoolRollingStarted`, `Succeeded`, `Failed` | `infrastructure`: `Node pool <pool> rolling upgrade <started, succeeded or failed> on <cluster>` |
| `Microsoft.ContainerService.ClusterSupportEnding`, `ClusterSupportEnded` | An `alert` change, `Kubernetes <version> support ending on <cluster>` (a warning) or `ended` (an error) |
| Any other type, including `Microsoft.ContainerService.NewKubernetesVersionAvailable` | None; a log only. It warns when the type contains `Fail` or `Error`, and for `Microsoft.EventGrid.SubscriptionDeletedEvent`. |

### Alert webhook (`azure-monitor`)

| Payload | Opsvorn alert |
| --- | --- |
| Common alert schema (`schemaId: azureMonitorCommonAlertSchema`, or any payload with `data.essentials`) | `monitorCondition: Fired` triggers and `Resolved` resolves. The dedup key is the alert id, lower-cased, so both match. |
| Severity `Sev0` to `Sev4` (also `0` to `4` and the words Critical, Error, Warning, Informational and Verbose) | critical, high, warning, info, info. Without a severity: critical. |
| `essentials` and `alertContext` | Summary `<rule> on <target>`, where the target is up to three configuration items (and `+N` more), else the resource name. Prometheus alerts add `: <summary>`. The details list the description, target resources, the configuration items, signal type, severity, fired and resolved times, the condition (metric, operator, threshold and observed value), the log search query and its result, Prometheus labels and annotations, smart detector findings, custom properties, and links to investigate the alert, the resource and the rule. |
| Activity Log alerts on Service Health | Dedup key `azure:servicehealth:<tracking id>`. Incidents are high (critical for high-impact incidents), action-required and security notices warnings. A resolved notice resolves. |
| Activity Log alerts on Resource Health | Dedup key `azure:resourcehealth:<resource>`. Unavailable is high, degraded a warning; available or resolved resolves. |
| Other Activity Log alerts | Trigger only: `<rule>: <operation> on <resource> (<status>)`. The event's level sets the severity (Critical → critical, Error → high, Warning → warning), else the rule's. |
| Older metric alert payloads (`AzureMonitorMetricAlert`, and classic `{status, context}`) | `Activated` triggers; `Resolved` and `Deactivated` resolve. The dedup key is the rule and the resource. |
| Older Activity Log alert payloads (`Microsoft.Insights/activityLogs`) | Trigger only, with the severity from the event's level, else a warning |
| Older log search alert payloads | Trigger only, with their `Severity`. Firings of a rule fold into one open alert, which never resolves from Azure; resolve it in Opsvorn. |
| Budget notifications | A warning per budget and threshold: `Budget <name> (<scope>): <spent> <unit> spent of <budget> <unit>` |

- Each request is one alert. An integration takes up to 600 requests a minute; more get `429`, which the action group retries.
- The action group retries 408, 429, 503, 504 and network errors up to 5 times. After that, it stops calling the webhook for 15 minutes.
- An unknown, empty or overlong token gets `404 Unknown integration key`.
- An empty body gets `400 Empty request body`, and a body that isn't JSON `400 The request body is not JSON`. A payload Opsvorn doesn't recognise gets `400 Not an Azure Monitor alert payload: enable the common alert schema on the action group webhook`.
- The webhook accepts any content type and answers `{"ok": true, "schema": "common", "processed": 1, "results": [...]}`.

### Metrics poller

Each poll reads the platform metrics of the subscription's resources of the selected types.

**Resources:** one paged list of the subscription's resources, filtered by type, resource group and tags in Opsvorn. It reads up to 100 pages and polls the first 5,000 matching resources. The poll warns when it stops there.

**Definitions:**

- The metric definitions of each resource type are read from one of its resources, cached for 6 hours and retried 30 minutes after a failure. A failed refresh keeps the old definitions.
- Metrics that can only be read with a dimension filter are skipped.
- Each metric is read at its finest time grain, up to one hour, usually one minute.

**Batching:**

- Opsvorn reads metrics with the regional batch API (`https://<region>.metrics.monitor.azure.com/subscriptions/<id>/metrics:getBatch`, API version 2023-10-01).
- A call takes up to 50 resources of the same type and region, and up to 20 metrics of the same namespace and grain. It asks for all five aggregations (average, count, maximum, minimum, total).
- Global resources (like Front Door) use the per-resource metrics API. So does a region whose batch endpoint fails with a network error or 404; it uses the per-resource API for an hour.
- The per-resource API is limited to 200 calls a poll; the rest is read at the next poll.
- Up to 4 calls run at a time.

**Kinds and units:**

- Each value is stored as a distribution: count, sum, min and max.
- Metrics whose primary aggregation is a total or a count become one value per grain: the total, with a count of 1. Queries can sum them.
- Averaged metrics keep Azure's count, sum, minimum and maximum, so the average and the extremes are both right.
- Units: `Bytes` → byte, `Seconds` → second, `Milliseconds` → millisecond, `Percent` → percent, `CountPerSecond` → count/second, `BytesPerSecond` → byte/second, `BitsPerSecond` → bit/second, `Cores` → core. `Count` and `Unspecified` have no unit.

**Tags and hosts:**

- Each series gets the account's tags, then the resource's tags (up to 40, keys cleaned up), then `name`, `parent`, `resource_group`, `subscription_id`, `type` and `region`. When two have the same key, the later one wins.
- `service` is the resource name, the service its logs get, unless the resource or the account has a `service` tag. `{service:shop-api}` then matches an App Service's metrics as well as its logs.
- Metric dimensions returned by Azure become tags too, after those (values up to 200 characters).
- VM metrics use the VM name as their host, so they join the VM's host in Infrastructure.

**Periods and late data:**

- A grain is read once it ended at least 3 minutes ago, Azure Monitor's usual ingestion delay.
- **Each grain is read once.** Opsvorn's metric store adds up points with the same series and timestamp, so reading a window again would double counts. A point that Azure publishes more than about 3 minutes after its grain ends is missed.
- Each resource and metric keeps its own read position. After a failure, the next poll continues from there, up to the catch-up window back: the backfill (15 minutes by default) or two poll intervals, whichever is longer.
- The first poll reads the backfill, at least the latest grain.

**Restarts:** the read positions are kept in memory. After a restart, the first poll resumes at the account's last write, aligned to the grain, so nothing is read twice. It reads at most the backfill.

**Requests:**

- Opsvorn's requests to Azure are paced at 1,200 a minute per account, with a burst of 100.
- Requests that fail with 429, 500, 502, 503 or 504, or a network error, are retried 3 times with backoff. Opsvorn honours `Retry-After` up to 20 s.
- A 429 on a batch stops that call for this poll; the poll's warning says Azure throttled metric reads. The Overview's **Quota and cost** panel counts them, with the remaining ARM reads that Azure reports.
- A 401 drops the cached token, and the next poll signs in again.
- A poll in which every call failed puts the account in error with the first error and its fix.

The poll's message reads like `Read 12,840 metric points from 42 resources and 12 virtual machines in 3.1 s`, followed by the first warning, if any. Azure Monitor publishes each minute a few minutes late, so a poll run right after another one reads `No new metric points from 42 resources…`.

### Metric names

Opsvorn names Azure metrics the way Datadog's Azure integration does, so dashboards and queries carry over.

**Prefix:** `azure.<provider>_<type>`, from the lower-cased resource type without `microsoft.`, with other characters replaced by `_`:

- `microsoft.sql/servers/databases` → `azure.sql_servers_databases`
- `microsoft.storage/storageaccounts` → `azure.storage_storageaccounts`
- `microsoft.containerservice/managedclusters` → `azure.containerservice_managedclusters`

Datadog's exceptions:

| Resource type | Prefix |
| --- | --- |
| `microsoft.compute/virtualmachines` | `azure.vm` |
| `microsoft.web/sites` | `azure.app_services`, or `azure.functions` for Function apps |
| `microsoft.web/sites/slots` | `azure.web_sites_slots` |
| `microsoft.cache/redis` | `azure.cache_redis` |
| `microsoft.documentdb/databaseaccounts` | `azure.cosmosdb` |

**Suffix:** the snake_case of the metric's REST name: `Percentage CPU` → `percentage_cpu`, `Http5xx` → `http5xx`, `UsedCapacity` → `used_capacity`.

For 304 metrics, Datadog uses the snake-cased display name instead. Opsvorn carries those overrides in `apps/server/src/telemetry/azure/dd-names.ts`, generated by comparing Azure's supported-metrics tables with Datadog's metric list. Redis has 181, Cosmos DB 56, SQL databases 28, App Service 14, Service Bus 9, Event Hubs 8, VMs 5 and load balancers 3. For example:

| Azure metric | Opsvorn and Datadog name |
| --- | --- |
| App Service `HttpResponseTime` | `azure.app_services.response_time` |
| App Service `Threads` | `azure.app_services.thread_count` |
| VM `Temp Disk Latency` | `azure.vm.temp_disk_latency_preview` |
| Redis `LatencyP99` | `azure.cache_redis.99th_percentile_latency` |
| SQL database `app_cpu_percent` | `azure.sql_servers_databases.app_cpu_percentage` |
| Load balancer `VipAvailability` | `azure.network_loadbalancers.data_path_availability` |
| Service Bus `ActiveMessages` | `azure.servicebus_namespaces.count_of_active_messages_in_a_queue_topic` |

### Resource types

The Subscriptions form offers these types. The first 15 are read by default; any other ARM type with platform metrics can be added.

| Resource type | Prefix | Default |
| --- | --- | --- |
| `microsoft.compute/virtualmachines` | `azure.vm` | ✓ |
| `microsoft.compute/virtualmachinescalesets` | `azure.compute_virtualmachinescalesets` | ✓ |
| `microsoft.web/sites` | `azure.app_services`, `azure.functions` | ✓ |
| `microsoft.web/serverfarms` | `azure.web_serverfarms` | ✓ |
| `microsoft.sql/servers/databases` | `azure.sql_servers_databases` | ✓ |
| `microsoft.dbforpostgresql/flexibleservers` | `azure.dbforpostgresql_flexibleservers` | ✓ |
| `microsoft.documentdb/databaseaccounts` | `azure.cosmosdb` | ✓ |
| `microsoft.cache/redis` | `azure.cache_redis` | ✓ |
| `microsoft.storage/storageaccounts` | `azure.storage_storageaccounts` | ✓ |
| `microsoft.containerservice/managedclusters` | `azure.containerservice_managedclusters` | ✓ |
| `microsoft.app/containerapps` | `azure.app_containerapps` | ✓ |
| `microsoft.network/loadbalancers` | `azure.network_loadbalancers` | ✓ |
| `microsoft.network/applicationgateways` | `azure.network_applicationgateways` | ✓ |
| `microsoft.servicebus/namespaces` | `azure.servicebus_namespaces` | ✓ |
| `microsoft.eventhub/namespaces` | `azure.eventhub_namespaces` | ✓ |
| `microsoft.dbformysql/flexibleservers` | `azure.dbformysql_flexibleservers` |  |
| `microsoft.cdn/profiles` | `azure.cdn_profiles` |  |
| `microsoft.keyvault/vaults` | `azure.keyvault_vaults` |  |
| `microsoft.containerregistry/registries` | `azure.containerregistry_registries` |  |
| `microsoft.apimanagement/service` | `azure.apimanagement_service` |  |

### VMs

Each poll lists the subscription's virtual machines with their power state (Compute API 2024-03-01), their network interfaces and public IPs, and the instances of up to 50 uniform scale sets. Up to 20,000 hosts.

| VM | Host field |
| --- | --- |
| Name; the computer name for uniform scale set instances | Host name (`source: azure`, no agent) |
| Subscription, resource group, region, zone, `vmId`, size, power state | Tags `subscription_id`, `resource_group`, `region`, `zone`, `vm_id`, `instance_type`, `power_state` |
| Scale set and instance id | Tags `scale_set`, `instance_id` |
| VM name or computer name, when it differs from the host name | Tags `vm_name`, `computer_name` |
| VM tags, account tags | Tags (up to 50 in all) |
| OS disk type, OS name and version (or the image) | Platform and OS |
| Size | Cores, from the size's name (`Standard_D4s_v5` → 4) |
| Private and public IPs | IPs |

A stopped, deallocated or deallocating VM stays listed, but it is marked as last seen when it stopped, or at least 31 minutes ago. Infrastructure therefore shows it as down.

The VM list honours the account's resource groups, not its resource tags.

### Costs and quotas

Prices are from Azure's pricing pages and retail price API in December 2026, for East US; check them for your account and region.

**Metric reads:**

- Azure Monitor bills platform metric API calls: the first million a month per subscription are free, then $0.01 per 1,000.
- A poll makes one batch call per 50 resources of a type and region, per 20 metrics: for each type and region, `ceil(resources / 50) × ceil(metrics / 20)`. 100 VMs with 60 metrics each is 6 calls a poll, 129,600 a month at 120 s, which is free.
- Azure's pricing FAQ adds that the number of metrics requested contributes to the cost of each call, so treat this count as a lower bound.
- **Test** estimates the calls assuming 30 metrics per resource type. The Overview's **Quota and cost** panel uses the calls counted in each subscription's last poll.
- Listing resources, definitions and VMs is a free Resource Manager read. Resource Manager allows bursts of 250 reads per subscription and region, refilled at 25 a second.

**Logs and changes:**

- **Event Hubs** Standard costs $0.03 per throughput unit-hour (about $22 a month for one) and $0.028 per million ingress events.
- **Streaming resource logs** to an Event Hub costs $0.25 per GB for the categories marked *Costs to export* in Azure's list of supported categories; the others are free. For the Activity Log, Azure's pricing page names only the Event Hubs charges.
- **Functions** on the Consumption plan: the first million executions and 400,000 GB-s a month are free, then $0.20 per million executions and $0.000016 per GB-s. One execution handles up to 100 events.
- **Event Grid** system topics: the first 100,000 operations a month are free, then $0.60 per million.
- **Log Analytics data export** (for AKS container logs) is billed per GB exported.

## Limits

| Limit | Value |
| --- | --- |
| Request body | 16 MB (`OPSVORN_INTAKE_MAX_BODY_MB`), 64 MB decompressed (`OPSVORN_INTAKE_MAX_DECOMPRESSED_MB`) |
| Records per request | 20,000; the rest are rejected and counted |
| Event Grid events per request | 10,000 |
| Alert webhook requests | 600 a minute per integration, one alert each |
| NSG flow tuples per record | 2,000 |
| Message length | 65,536 characters |
| Attributes per log | 64 KB of JSON |
| Tags per log | 100 |
| Resource types per subscription | 100 |
| Resource groups, resource tags | 100, 20 |
| Resources polled per subscription | 5,000 |
| Per-resource metric calls per poll | 200 |
| VMs per subscription | 20,000, and 50 uniform scale sets |
| Catch-up after downtime | The backfill, 15 minutes by default, at most 6 hours |
| Diagnostic settings per resource | 5 (Azure's limit) |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No logs | **Overview → Push endpoints** shows the forwarder's requests and the last error. The forwarder's log (**Function App → Log stream**) has a line per invocation. Check that the diagnostic setting targets the `opsvorn-logs` hub in the resource's region; data from a new setting should start within 90 minutes. |
| `Opsvorn answered 401 …: check OPSVORN_INGEST_KEY` in the forwarder's log | The ingest key is wrong or revoked. Update the `OPSVORN_INGEST_KEY` app setting; the trigger keeps retrying the batch, so the waiting events are then delivered. |
| `Opsvorn answered 404 …: check OPSVORN_ENDPOINT` | `OPSVORN_ENDPOINT` must be Opsvorn's base URL, reachable from Azure over HTTPS. |
| `Opsvorn rejected N records: …` | The reasons are in the line, and in the response's `errors`. Records older than the log retention are rejected. |
| `dropped an event of N bytes: Opsvorn answered 413` | A single Event Hubs event is larger than the body limit: Opsvorn's (`OPSVORN_INTAKE_MAX_BODY_MB`) or a proxy's in front of it, such as nginx's `client_max_body_size`. |
| Creating the event subscription fails | Event Grid couldn't validate the endpoint. Opsvorn must be reachable over HTTPS with a valid certificate, and the URL must carry a valid key. |
| No change events | Event Grid: check `az eventgrid event-subscription show --name opsvorn --source-resource-id /subscriptions/<id>` and the subscription's delivery metrics. Activity Log: check the subscription's diagnostic setting `opsvorn` (`az monitor diagnostic-settings subscription list`). Reads and failed operations are skipped on purpose. |
| A change appears once although both paths are on | Expected: the Activity Log and Event Grid share the dedup key. |
| An alert rule doesn't page | Add the `opsvorn` action group to the rule, and keep the common alert schema on: without it, Opsvorn understands only metric, log search, Activity Log and budget alerts, and answers others with `400 Not an Azure Monitor alert payload`. The portal's **Test action group** sends a sample alert, which Opsvorn opens like any other. |
| **Test**: `paste the secret's Value … not its Secret ID` | The client secret is wrong (`AADSTS7000215`). Paste the `password` that `create-for-rbac` printed. |
| **Test**: the secret expired | `AADSTS7000222`. Create a new one with `az ad sp credential reset --id <appId>`. |
| **Test**: no such application or tenant | `AADSTS700016` or `AADSTS90002`. Check the client ID and the tenant. |
| **Test**: `use a service principal, not a user account` | Entra ID didn't find the account (`AADSTS50034` or `AADSTS50126`). Use a service principal's client ID and secret. |
| **Test**: `can't read subscription` | Give the identity Monitoring Reader: `az role assignment create --assignee <client id> --role "Monitoring Reader" --scope /subscriptions/<id>`. A new role assignment can take up to 10 minutes to apply. |
| **Test**: `not registered for Azure Monitor` | `az provider register --namespace Microsoft.Insights --subscription <id>` |
| **Test**: `not running on Azure with a managed identity` | Opsvorn couldn't reach the identity endpoint. Use a client secret, or run Opsvorn on Azure with a managed identity. |
| **Test**: `AZURE_FEDERATED_TOKEN_FILE is not set` | Enable workload identity on Opsvorn's pod: the label `azure.workload.identity/use: "true"` and a service account annotated with the client ID. |
| **Test**: `No federated credential matches the token` | Add a federated credential to the app registration or managed identity, with the cluster's OIDC issuer and the subject `system:serviceaccount:<namespace>:<service account>`. |
| **Test**: no resources of the selected types | Check the resource types, groups and tags. The message says how many resources the subscription has. |
| `Azure Monitor throttled metric reads (429)` | Poll less often, or read fewer types. The rest is read at the next poll. |
| A metric is missing | Is its resource type selected? Metrics that need a dimension filter are skipped. New metric definitions show up within 6 hours. |
| Counts look low right after a restart | The grain that wasn't yet settled when Opsvorn stopped is read at the next poll, but a gap longer than the backfill is lost. See [Metrics poller](#metrics-poller). |
| A stopped or deleted VM still shows | A stopped VM is listed as down. A deleted one is no longer reported, so it goes down too, and is removed after `OPSVORN_HOST_RETENTION_DAYS` (7 by default) without being seen. |

## Measured throughput

Measured on a busy 8-core laptop shared with other jobs. Requests ran in-process (Fastify inject, no network) into Opsvorn's real log store on embedded Postgres (PGlite).

| Path | Rate |
| --- | --- |
| `/azure/logs`, requests of 1,000 records (20 envelopes of 50, one per line, as the forwarder sends them) | 1,252–2,257 records per second |
| Split and convert only | 40–61 µs per record |

The records mixed 11 kinds: App Service HTTP, console and application logs, `ContainerLogV2`, Functions, Front Door access, Key Vault, SQL errors, and Application Insights requests, HTTP dependencies and traces.

A production Postgres on a dedicated server is expected to be faster. A forwarder instance handles one batch of up to 100 events at a time, and Functions runs up to one instance per hub partition (4 by default).

To reproduce:

```sh
OPSVORN_TEST_WORKERS=2 pnpm --filter @opsvorn/server exec vitest run test/gcp-azure-throughput.test.ts
```

## What was tested

Tested by the server test suite (`apps/server/test/azure-*.test.ts`), with payloads built from Azure's documented schemas and samples:

- **`azure-logs.test.ts`** covers the mapping:
  - envelopes, concatenated envelopes, NDJSON and arrays, partly broken bodies and byte-order marks;
  - every category handler: App Service, Functions, AKS audit and control plane, `ContainerLogV2`, SQL, Key Vault, Application Gateway, Front Door, NSG flows, and the generic mapping;
  - the Activity Log: writes, failed and read-like operations, deletes and deployments, Service Health and Resource Health;
  - Application Insights: W3C ids, dependencies, hashed legacy ids, `|trace.span.` ids, traces, exceptions and events, and rows without ids;
  - Event Grid: both schemas, binary mode and base64 data, validation, the dedup key shared with the Activity Log, slot swaps, image pushes and AKS events;
  - alerts: common schema severities, metric alerts firing and resolving, log search, Activity Log, Service Health, Resource Health and Prometheus alerts, the older schemas and unknown payloads;
  - metric names: every metric of Datadog's Azure list, prefixes, summaries and samples.
- **`azure-intake.test.ts`** covers the endpoints:
  - logs, spans and changes stored; concatenated envelopes and gzip; the ingest key;
  - bodies that aren't JSON, storage outages (503 with `Retry-After`) and records the store rejects;
  - the Event Grid and CloudEvents handshakes, an Entra ID token in `Authorization`, CloudEvents batches and binary mode;
  - a change seen in the Activity Log and Event Grid stored once, and deliveries without events;
  - the Overview and its access;
  - the alert webhook opening and resolving alerts, severities, the older schemas with any content type, unknown tokens and payloads.
- **`azure-poller.test.ts`** goes through the cloud-accounts API (test, create, poll) against a fake Entra ID, Resource Manager, Azure Monitor and Compute API:
  - client secrets, managed identity, and workload identity reading the token file each time;
  - test messages for wrong secrets, missing roles, disabled subscriptions, empty selections and invalid settings;
  - distributions with their tags, VMs as hosts, errors with their fix, and new tokens after a 401;
  - batches per region, the per-resource fallback, the cursors, restart resume, and the catch-up.
- **`azure-forwarder.test.ts`** runs the forwarder's code:
  - the trigger declaration, and the compiled `main.json` in sync with the function;
  - packing, endpoint normalization, gzip and the key, retries with `Retry-After`;
  - splitting on 413, drops, configuration errors, and no resend after a retried batch;
  - end to end into Opsvorn, with the right and a wrong key.

Other checks:

- The wizard's commands were rendered for every option, and the shell blocks pass `bash -n`.
- `main.bicep`, `activity-log.bicep`, and the wizard's `opsvorn.bicepparam` and `opsvorn-extras.bicep` build with Bicep CLI 0.49.2.

**Expected but not tested against Azure:**

- The Functions host running the forwarder on real Event Hubs batches.
- Real Event Grid deliveries and validation.
- Real action group calls.
- The live Entra ID, Resource Manager, Azure Monitor and Compute APIs.
- Deploying the template or running the commands in a real subscription.
- Prices and quotas.

## Try it locally

`apps/server/scripts/dev-gcp-azure.ts` starts an in-memory Opsvorn with fake Google Cloud and Azure APIs, a project and a subscription, an hour of backfilled data and live traffic:

```sh
PORT=4007 pnpm --filter @opsvorn/server exec tsx scripts/dev-gcp-azure.ts
```

Sign in as `dev@example.com` / `opsvorn-dev-pass`, then open **Data sources → Cloud → Microsoft Azure**. The script prints an ingest key.

To push a log by hand (any Opsvorn, with an ingest key):

```sh
curl -s http://localhost:4007/azure/logs -H "authorization: Bearer $OPSVORN_KEY" -H 'content-type: application/json' -d '{"records":[{
  "resourceId": "/SUBSCRIPTIONS/00000000-0000-0000-0000-000000000000/RESOURCEGROUPS/SHOP/PROVIDERS/MICROSOFT.WEB/SITES/CHECKOUT",
  "category": "AppServiceHTTPLogs",
  "properties": { "CsMethod": "POST", "CsUriStem": "/api/pay", "ScStatus": "503", "TimeTaken": "250", "CIp": "203.0.113.9", "ComputerName": "RD0003FF" }
}]}'
```

The answer is `{"received":1,"accepted":1,"rejected":0,"errors":[],"logs":1,"spans":0,"changes":0}`. The log appears in Logs with service `checkout`, message `POST /api/pay 503 250ms` and status error.
