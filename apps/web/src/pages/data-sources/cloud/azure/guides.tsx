// Get started guides for Azure workloads: AKS (the shared collector Helm values) and App Service /
// Azure Functions (OpenTelemetry app settings, or Application Insights streamed through Event Hubs).
import { AppWindow, ShipWheel } from 'lucide-react';
import type { GuideContext, SourceGuide } from '../../guides';
import { COLLECTOR_CHART_VERSION, COLLECTOR_POD_ENV, collectorInstall, collectorValues } from '../gcp/guides';
import { lines, sq } from '../gcp/shell';
import { INSIGHTS_CATEGORIES } from './scripts';

/** App settings that point an OpenTelemetry SDK (or the Functions host) at Opsvorn. */
const otelSettings = (c: GuideContext, service: string) => [
  `  OTEL_SERVICE_NAME=${service} \\`,
  `  OTEL_EXPORTER_OTLP_ENDPOINT=${sq(c.base)} \\`,
  '  OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \\',
  `  OTEL_EXPORTER_OTLP_HEADERS=${sq(`x-opsvorn-key=${c.key}`)} \\`,
  '  OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production',
];

export const AZURE_GUIDES: SourceGuide[] = [
  {
    id: 'aks',
    group: 'collectors',
    label: 'Azure Kubernetes Service',
    tagline: 'OpenTelemetry Collector on every node, with container logs and kubelet metrics',
    icon: <ShipWheel />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Install the OpenTelemetry Collector as a DaemonSet with its Helm chart. It receives OTLP from your pods, tails the logs of every container on its node, adds the namespace, pod, deployment, node and cluster, and sends node, pod and container metrics from the kubelet. Control plane logs (API server, audit, autoscaler) and the cluster’s platform metrics come from the Azure setup (Data sources → Cloud → Microsoft Azure).',
    notes: () => [
      'Container Insights sends container logs to a Log Analytics workspace rather than through diagnostic settings, so the collector reads /var/log/pods on each node instead. Turn off Container Insights’ log collection once you don’t need it there.',
      'Resource detection adds cloud.platform azure_aks and the cluster name, which it reads from the node resource group (MC_<group>_<cluster>_<location>). With a custom node resource group, name the cluster yourself: add OTEL_RESOURCE_ATTRIBUTES=k8s.cluster.name=<name> to extraEnvs.',
      'The nodeSelector keeps the collector on Linux nodes; Windows node pools need their own collector image and configuration.',
      'Node pools with taints need matching tolerations in the values, or the collector doesn’t run on their nodes.',
    ],
    endpoints: (c) => [{ label: 'OTLP (collector exporter)', url: c.base }],
    snippets: (c) => [
      {
        label: 'opsvorn-otel-values.yaml',
        hint: `Values for the OpenTelemetry Collector Helm chart (version ${COLLECTOR_CHART_VERSION}). Save them as opsvorn-otel-values.yaml.`,
        code: collectorValues(c, { detector: 'aks', logs: ['# Container logs: stdout and stderr of every pod on the node.', 'logsCollection:', '  enabled: true'] }),
      },
      {
        label: 'Install',
        hint: 'Run with kubectl pointed at the cluster (az aks get-credentials). Stores the ingest key in a Kubernetes secret, then installs the chart in the opsvorn namespace.',
        code: collectorInstall(c),
      },
      {
        label: 'Your apps',
        hint: 'OpenTelemetry SDKs read these variables. Pods send OTLP to the collector on their own node, which adds the Kubernetes metadata.',
        code: COLLECTOR_POD_ENV,
      },
    ],
  },
  {
    id: 'azure-app-service',
    group: 'apps',
    label: 'Azure App Service and Functions',
    tagline: 'OpenTelemetry in place of the Application Insights SDK, or Application Insights streamed',
    icon: <AppWindow />,
    signals: ['spans', 'metrics', 'logs'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Point an OpenTelemetry SDK at Opsvorn with app settings, which reach the app as environment variables; for Azure Functions, switch the Functions host to OpenTelemetry too. Staying on Application Insights? Keep it, and stream its requests, dependencies, traces and exceptions through the Event Hub of the Azure setup (Data sources → Cloud → Microsoft Azure).',
    notes: () => [
      'Changing app settings restarts the app. To keep the key out of the settings, store x-opsvorn-key=<key> in Key Vault and set OTEL_EXPORTER_OTLP_HEADERS to @Microsoft.KeyVault(VaultName=my-vault;SecretName=opsvorn-otlp-headers); the app’s managed identity needs to read the secret.',
      'With "telemetryMode": "OpenTelemetry", the Functions host sends its own logs and traces (invocations, triggers) over OTLP as well. Without APPLICATIONINSIGHTS_CONNECTION_STRING it stops sending to Application Insights.',
      'Streamed from Application Insights, requests and dependencies become spans; trace messages, exceptions and custom events become logs. With W3C trace context (current SDKs), their trace and span ids match OpenTelemetry’s.',
      'Diagnostic settings only stream to an Event Hub in the same region, and only workspace-based Application Insights resources have them. A new setting can take up to 90 minutes to start streaming.',
    ],
    endpoints: (c) => [{ label: 'OTLP', url: c.base }],
    snippets: (c) => [
      {
        label: 'App Service',
        hint: 'The app needs an OpenTelemetry SDK (or the language’s zero-code agent); these settings configure its exporter.',
        code: lines('az webapp config appsettings set --resource-group my-apps --name checkout --settings \\', ...otelSettings(c, 'checkout')),
      },
      {
        label: 'Azure Functions',
        hint: 'Also add "telemetryMode": "OpenTelemetry" next to "version": "2.0" in host.json and redeploy, so the Functions host exports over OTLP too.',
        code: lines(
          'az functionapp config appsettings set --resource-group my-apps --name billing-jobs --settings \\',
          ...otelSettings(c, 'billing-jobs'),
          '# Stop sending to Application Insights as well (optional):',
          'az functionapp config appsettings delete --resource-group my-apps --name billing-jobs \\',
          '  --setting-names APPLICATIONINSIGHTS_CONNECTION_STRING',
        ),
      },
      {
        label: 'Keep Application Insights',
        hint: 'Uses the Event Hub and the forwarder that the Azure setup deploys (resource group opsvorn-logs, deployment opsvorn).',
        code: lines(
          'HUB=$(az deployment group show --resource-group opsvorn-logs --name opsvorn --query properties.outputs.eventHubName.value -o tsv)',
          'RULE=$(az deployment group show --resource-group opsvorn-logs --name opsvorn --query properties.outputs.diagnosticsRuleId.value -o tsv)',
          'INSIGHTS=$(az resource show --resource-group my-apps --name checkout-insights \\',
          '  --resource-type Microsoft.Insights/components --query id -o tsv)',
          'az monitor diagnostic-settings create --name opsvorn --resource "$INSIGHTS" \\',
          '  --event-hub "$HUB" --event-hub-rule "$RULE" \\',
          `  --logs '${JSON.stringify(INSIGHTS_CATEGORIES.map((category) => ({ category, enabled: true })))}'`,
        ),
      },
    ],
  },
];
