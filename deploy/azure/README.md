# Azure logs to Opsvorn

Azure resources stream their logs to an Event Hub through diagnostic settings. The Opsvorn forwarder,
an Azure Function, reads the hub and posts the records to Opsvorn's `POST /azure/logs`. The full
reference (what Opsvorn makes of each log category, limits, troubleshooting) is in
[docs/ingest/azure.md](../../docs/ingest/azure.md).

| Path | What it is |
| --- | --- |
| `forwarder/` | The forwarder function: plain JavaScript without npm dependencies, Functions runtime 4, Node.js 22 or later, `function.json` programming model |
| `bicep/main.bicep` | Event Hubs namespace and hub, a Function App running the forwarder, and the diagnostic setting that streams the subscription's Activity Log |
| `bicep/main.json` | The same template compiled to ARM JSON (`bicep build main.bicep`), for the portal's *Deploy a custom template* |
| `bicep/activity-log.bicep` | Only the Activity Log diagnostic setting, to add other subscriptions to an existing hub |

## 1. Deploy the hub and the forwarder

You need the Azure CLI, Contributor on a resource group, and an Opsvorn reachable from Azure over
HTTPS. Create an ingest key in Opsvorn (*Data sources > Ingest keys*), then:

```sh
az group create --name opsvorn-logs --location westeurope
az deployment group create --resource-group opsvorn-logs --name opsvorn \
  --template-file deploy/azure/bicep/main.bicep \
  --parameters opsvornEndpoint=https://opsvorn.example.com opsvornIngestKey=<ingest key>
```

`main.json` takes the same parameters (`--template-file deploy/azure/bicep/main.json`), or paste
it into the portal (*Deploy a custom template > Build your own template in the editor*).

| Parameter | Default | Notes |
| --- | --- | --- |
| `opsvornEndpoint` | required | Opsvorn's base URL. The forwarder posts to `<opsvornEndpoint>/azure/logs`. |
| `opsvornIngestKey` | required | An Opsvorn ingest key, stored as the `OPSVORN_INGEST_KEY` app setting. |
| `location` | the group's region | Diagnostic settings of a regional resource can only target a hub in the same region: deploy once per region you collect from. |
| `namePrefix` | `opsvorn` | 3 to 11 lowercase letters and digits. Names get a suffix unique to the resource group. |
| `eventHubSku`, `eventHubCapacity` | `Standard`, `1` | One Standard throughput unit takes 1 MB/s or 1,000 events/s in. |
| `eventHubName` | `opsvorn-logs` | The hub diagnostic settings write to. |
| `partitionCount` | `4` | Up to this many forwarder instances read in parallel. |
| `retentionDays` | `1` | How long the hub keeps events while Opsvorn is unreachable (1 to 7 days on Standard). |
| `streamActivityLog` | `true` | Streams the subscription's Activity Log. Needs Owner, Contributor or Monitoring Contributor on the subscription; set `false` if you only have rights on the resource group. |
| `activityLogCategories` | all eight | `Administrative`, `Security`, `ServiceHealth`, `Alert`, `Recommendation`, `Policy`, `Autoscale`, `ResourceHealth`. |
| `deployForwarderCode` | `true` | Deploys the forwarder inline. Set `false` to deploy it as a zip (section 2). |

It creates:
- An Event Hubs namespace and hub.
- A namespace rule `opsvorn-diagnostics` (Manage, Listen, Send) that diagnostic settings use, and a listen-only hub rule `opsvorn-forwarder` for the function.
- A storage account for the Functions runtime.
- A Windows Consumption plan, and a Function App with the app settings `OPSVORN_ENDPOINT`, `OPSVORN_INGEST_KEY`, `EVENT_HUB_NAME` and `EventHubConnection`.

The outputs `eventHubName` and `diagnosticsRuleId` are what diagnostic settings need:

```sh
HUB=$(az deployment group show -g opsvorn-logs -n opsvorn --query properties.outputs.eventHubName.value -o tsv)
RULE=$(az deployment group show -g opsvorn-logs -n opsvorn --query properties.outputs.diagnosticsRuleId.value -o tsv)
```

Costs on the Azure side:
- The Event Hubs namespace is billed per throughput unit-hour, plus ingress events.
- The Consumption plan is billed per execution and GB-second; one execution handles up to 100 events.
- Streaming resource logs to an Event Hub is billed per GB only for the categories marked *Costs to export* in Azure's list of supported categories; the others are free. Log Analytics data export (section 4) is billed per GB too.

## 2. Deploy the forwarder code yourself

The template writes the function inline, from the copies of `function.json` and `index.js`
embedded in `main.json`. To deploy it as a package instead (with `deployForwarderCode=false`, or to
update the code later):

```sh
cd deploy/azure/forwarder
zip -r ../opsvorn-forwarder.zip host.json package.json OpsvornForwarder
az functionapp deployment source config-zip --resource-group opsvorn-logs \
  --name <functionAppName output> --src ../opsvorn-forwarder.zip
```

To run it in a Function App of your own, use Functions runtime `~4` with
`FUNCTIONS_WORKER_RUNTIME=node` and Node.js 22 or later. The app must not use the v4 Node.js
programming model (an `@azure/functions` dependency), because that model doesn't load
`function.json` functions. Set these app settings:

| Setting | Value |
| --- | --- |
| `OPSVORN_ENDPOINT` | Opsvorn's base URL |
| `OPSVORN_INGEST_KEY` | An ingest key |
| `EVENT_HUB_NAME` | The hub to read |
| `EventHubConnection` | A connection string with Listen rights. Identity-based connections also work: set `EventHubConnection__fullyQualifiedNamespace=<namespace>.servicebus.windows.net` and give the app's identity *Azure Event Hubs Data Receiver*. |

The function reads the `$Default` consumer group. If other readers use that group on a hub, give
Opsvorn its own hub.

## 3. Send the logs of existing resources

One diagnostic setting per resource, sending every log category (`allLogs`) to the hub:

```sh
az monitor diagnostic-settings create --name opsvorn --resource <resource id> \
  --event-hub "$HUB" --event-hub-rule "$RULE" \
  --logs '[{"categoryGroup":"allLogs","enabled":true}]'
```

For every resource of one type in a resource group:

```sh
for id in $(az resource list --resource-group shop --resource-type Microsoft.Web/sites --query "[].id" -o tsv); do
  az monitor diagnostic-settings create --name opsvorn --resource "$id" \
    --event-hub "$HUB" --event-hub-rule "$RULE" \
    --logs '[{"categoryGroup":"allLogs","enabled":true}]'
done
```

Some resource types only have some categories, or no `allLogs` group: list their categories with
`az monitor diagnostic-settings categories list --resource <id>` and name them
(`--logs '[{"category":"AuditEvent","enabled":true}]'`). A resource can have at most five
diagnostic settings. To cover a whole subscription or management group, assign the built-in Azure
Policy initiative that enables resource logging to an Event Hub for supported resources (search
the policy definitions for "resource logging for supported resources to Event Hub").

The categories Opsvorn maps specifically:

| Service | Categories |
| --- | --- |
| App Service | `AppServiceHTTPLogs`, `AppServiceConsoleLogs`, `AppServiceAppLogs` (and the other `AppService*` categories as generic logs) |
| Azure Functions | `FunctionAppLogs` |
| AKS | `kube-audit` or `kube-audit-admin` (smaller: without get and list requests), `kube-apiserver` and the other control plane logs |
| Azure SQL | `SQLSecurityAuditEvents`, `Errors`, `Timeouts`, `Blocks`, `Deadlocks` (the other categories as generic logs with the database name) |
| Key Vault | `AuditEvent` |
| Application Gateway | `ApplicationGatewayAccessLog`, `ApplicationGatewayFirewallLog` |
| Front Door and CDN | `FrontDoorAccessLog`, `FrontDoorHealthProbeLog`, `FrontDoorWebApplicationFirewallLog`, `AzureCdnAccessLog` |
| Application Insights (workspace-based) | `AppRequests`, `AppDependencies` (spans), `AppTraces`, `AppExceptions`, `AppEvents` (logs) |
| Subscription | the Activity Log (change events and alerts), via `streamActivityLog` or `activity-log.bicep` |

For Application Insights, add the diagnostic setting on the Application Insights resource itself:

```sh
az monitor diagnostic-settings create --name opsvorn --resource <application insights resource id> \
  --event-hub "$HUB" --event-hub-rule "$RULE" \
  --logs '[{"category":"AppRequests","enabled":true},{"category":"AppDependencies","enabled":true},{"category":"AppTraces","enabled":true},{"category":"AppExceptions","enabled":true},{"category":"AppEvents","enabled":true}]'
```

To add another subscription's Activity Log to the same hub:

```sh
az deployment sub create --subscription <other subscription> --location westeurope \
  --template-file deploy/azure/bicep/activity-log.bicep \
  --parameters authorizationRuleId="$RULE" eventHubName="$HUB"
```

## 4. AKS container logs

Container stdout and stderr don't go through diagnostic settings. They go from Container Insights
to a Log Analytics workspace (table `ContainerLogV2`). Export that table to the hub:

```sh
az monitor log-analytics workspace data-export create --resource-group <workspace group> \
  --workspace-name <workspace> --name opsvorn --tables ContainerLogV2 \
  --destination <namespace resource id> --event-hub-name "$HUB"
```

You can also skip Azure for container logs: run an OpenTelemetry Collector as a DaemonSet that
reads the node's container log files and sends them, with host and pod metrics, straight to Opsvorn
(see the AKS guide in Opsvorn, *Data sources > Get started*).

## 5. Check it works

- In Opsvorn, the Azure page (*Data sources > Cloud > Azure*) shows the first records within a minute
  or two of the first diagnostic setting, and the Logs explorer has them under `source:azure.*`.
- The forwarder logs one line per invocation, for example `Opsvorn forwarder: 12 events in 1 request,
  480 records accepted, 0 rejected`. The template doesn't create Application Insights: to see these
  lines, enable it on the Function App, or open *Log stream*.
- In the namespace's metrics, *Outgoing Messages* should follow *Incoming Messages*.

| Symptom | Cause |
| --- | --- |
| `Opsvorn answered 401 ...: check OPSVORN_INGEST_KEY` | The key is wrong, revoked, or not an ingest key. Fix the app setting; the batch is retried. |
| `Opsvorn answered 404 ...: check OPSVORN_ENDPOINT` | The endpoint isn't Opsvorn's base URL. |
| `Opsvorn is unreachable (...)` | DNS, TLS or firewall: Opsvorn must accept HTTPS from Azure's outbound addresses. |
| `Opsvorn answered 429/503 ...; retrying in ...` | Opsvorn is shedding load. The forwarder backs off; events wait in the hub (up to `retentionDays`). |
| `dropped N events: Opsvorn answered 400 ...` | The events weren't JSON. Opsvorn doesn't accept them, so they are not retried. |
| `Opsvorn rejected N records: ...` | Records Opsvorn couldn't store (for example not JSON objects, or older than the log retention); the rest of the batch was stored. |

A failed invocation is retried by the trigger's retry policy (exponential backoff from 10 seconds
to 5 minutes, without limit), so the hub's checkpoint doesn't move past events Opsvorn hasn't
received. Requests Opsvorn already accepted are not sent again when a batch is retried, as long as
the same instance retries it within an hour.
